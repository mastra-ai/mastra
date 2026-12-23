import type { Lock, QueueEntry, StateAdapter } from 'chat';

import type { MastraServerCache } from '../cache/base';
import type { LeaseProvider } from '../events/pubsub';
import type { IMastraLogger } from '../logger/logger';
import type { StorageThreadType } from '../memory/types';
import type { MemoryStorage } from '../storage/domains/memory/base';

/** Chat SDK value keys a different worker may need to read back. */
const SHARED_VALUE_PREFIXES = [
  'modal-context:',
  'thread-state:',
  'channel-state:',
  'chat:callback:',
  'chat:callback-receipt:',
  // Mastra's: a tool call's running card, retired by whichever worker renders the call's outcome.
  'tool-card:',
];

/**
 * Button callback tokens: the SDK locks, reads, and deletes one to fire its
 * callback once, so its lock and delete must reach every worker.
 */
const CALLBACK_TOKEN_PREFIX = 'chat:callback:';

const EVICTION_INTERVAL_MS = 60_000;

interface CachedValue<T = unknown> {
  value: T;
  expiresAt: number | null; // null = no expiry
  /**
   * Only this worker has it (the shared write failed, or it was a conditional
   * write, which never goes through the shared cache), so it beats the shared copy.
   */
  localOnly?: boolean;
}

/**
 * Chat SDK StateAdapter backed by Mastra storage.
 *
 * Thread subscriptions are persisted to the Mastra `MemoryStorage` domain
 * using thread metadata (`channel_subscribed`), so they survive restarts.
 *
 * One-shot claims (`setIfNotExists` with a TTL, e.g. message dedup) and button
 * callback locks go through the pubsub's {@link LeaseProvider} when one is
 * given, so workers sharing a lease backend (Redis, Valkey) agree on who
 * handles a message. Thread locks stay per process: the queue, burst, and
 * debounce strategies park messages in this process's queue, which only the
 * local lock holder drains.
 *
 * Values another worker may need to read back — modal context, thread and
 * channel state, and button callback tokens and receipts — go through a shared
 * server cache when one is given. Turn tracking (`active-turn:`/`abort-turn:`)
 * is polled every 250 ms while a run streams, so it stays per process, as do
 * lists and queues.
 */
export class MastraStateAdapter implements StateAdapter {
  private memoryStore: MemoryStorage;
  private getOwnerId?: () => string | null;
  private logger?: IMastraLogger;
  private leaseProvider?: LeaseProvider;
  private sharedCache?: MastraServerCache;
  private connected = false;
  private connectPromise: Promise<void> | null = null;

  // In-memory ephemeral state (cache, locks, lists, queues)
  private readonly cache = new Map<string, CachedValue>();
  private readonly locks = new Map<string, Lock>();
  private readonly lists = new Map<string, { values: unknown[]; expiresAt: number | null }>();
  private readonly queues = new Map<string, QueueEntry[]>();
  private lastEviction = 0;

  constructor(
    memoryStore: MemoryStorage,
    getOwnerId?: () => string | null,
    logger?: IMastraLogger,
    leaseProvider?: LeaseProvider,
    sharedCache?: MastraServerCache,
  ) {
    this.memoryStore = memoryStore;
    this.getOwnerId = getOwnerId;
    this.logger = logger;
    this.leaseProvider = leaseProvider;
    this.sharedCache = sharedCache;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (!this.connectPromise) {
      this.connectPromise = Promise.resolve().then(() => {
        this.connected = true;
      });
    }
    await this.connectPromise;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.connectPromise = null;
    this.cache.clear();
    this.locks.clear();
    this.lists.clear();
    this.queues.clear();
  }

  // ---------------------------------------------------------------------------
  // Subscriptions — persisted via Mastra thread metadata
  // ---------------------------------------------------------------------------

  async subscribe(threadId: string): Promise<void> {
    // Find the Mastra thread mapped to this external thread ID and mark it
    const thread = await this.findThreadByExternalId(threadId);
    if (!thread) {
      this.logger?.warn(
        `subscribe(${threadId}) ignored: no Mastra thread is mapped to this chat thread. Use AgentChannels.subscribeThread() for threads the bot started itself.`,
      );
      return;
    }
    await this.setSubscribed(thread, 'true');
  }

  async unsubscribe(threadId: string): Promise<void> {
    const thread = await this.findThreadByExternalId(threadId);
    if (!thread) return;
    await this.setSubscribed(thread, 'false');
  }

  // Updates from the latest metadata: other writers (such as the reply tool's
  // call records) share these thread metadata keys.
  private async setSubscribed(thread: StorageThreadType, subscribed: 'true' | 'false') {
    await this.memoryStore.updateThreadMetadata({
      id: thread.id,
      resourceId: thread.resourceId,
      update: latest => ({ channel_subscribed: subscribed, ...this.ownerStamp(latest.metadata) }),
    });
  }

  async isSubscribed(threadId: string): Promise<boolean> {
    const thread = await this.findThreadByExternalId(threadId);
    if (!thread) return false;
    return (thread.metadata as Record<string, unknown>)?.channel_subscribed === 'true';
  }

  // ---------------------------------------------------------------------------
  // Cache — in-memory with TTL
  // ---------------------------------------------------------------------------

  async get<T = unknown>(key: string): Promise<T | null> {
    const local = this.liveEntry(key);
    if (local?.localOnly) return local.value as T;
    // A consumed callback token may linger in this worker's copy, so a failed
    // read fails the interaction rather than firing the callback again.
    const shared = await this.withSharedCache(
      key,
      async cache => ((await cache.get(this.cacheKey(key))) ?? null) as T,
      { rethrow: key.startsWith(CALLBACK_TOKEN_PREFIX) },
    );
    if (shared === undefined) return (local?.value ?? null) as T | null;
    // The shared cache answered: its absence means the value was consumed or expired.
    if (shared === null) this.cache.delete(key);
    return shared;
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.evictExpired();
    const stored = await this.withSharedCache(key, async cache => {
      await cache.set(this.cacheKey(key), value, ttlMs);
      return true;
    });
    // Kept either way: a copy answers this worker's reads if the cache later fails.
    this.cache.set(key, {
      value,
      expiresAt: ttlMs ? Date.now() + ttlMs : null,
      ...(stored ? {} : { localOnly: true }),
    });
  }

  async setIfNotExists(key: string, value: unknown, ttlMs?: number): Promise<boolean> {
    if (this.liveEntry(key)) return false;
    // Reserve before awaiting so concurrent claims in this process can't both win.
    const entry: CachedValue = { value, expiresAt: ttlMs ? Date.now() + ttlMs : null, localOnly: true };
    this.cache.set(key, entry);
    // A fresh owner per claim: acquiring with the same owner again succeeds,
    // so reusing one would let a retried delivery win twice. Claims are never
    // released; they expire with their TTL.
    if (ttlMs && !(await this.acquireSharedLease(this.leaseKey('claim', key), crypto.randomUUID(), ttlMs))) {
      if (this.cache.get(key) === entry) this.cache.delete(key);
      return false;
    }
    return true;
  }

  async delete(key: string): Promise<void> {
    this.cache.delete(key);
    // A callback token left behind could fire its callback again, so fail the
    // interaction instead of falling back.
    await this.withSharedCache(key, cache => cache.delete(this.cacheKey(key)), {
      rethrow: key.startsWith(CALLBACK_TOKEN_PREFIX),
    });
  }

  // ---------------------------------------------------------------------------
  // Lists — in-memory with TTL
  // ---------------------------------------------------------------------------

  async appendToList(key: string, value: unknown, options?: { maxLength?: number; ttlMs?: number }): Promise<void> {
    let entry = this.lists.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      entry = undefined;
    }
    const values = entry?.values ?? [];
    values.push(value);
    if (options?.maxLength && values.length > options.maxLength) {
      values.splice(0, values.length - options.maxLength);
    }
    this.lists.set(key, {
      values,
      expiresAt: options?.ttlMs ? Date.now() + options.ttlMs : (entry?.expiresAt ?? null),
    });
  }

  async getList<T = unknown>(key: string): Promise<T[]> {
    const entry = this.lists.get(key);
    if (!entry) return [];
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.lists.delete(key);
      return [];
    }
    return entry.values as T[];
  }

  // ---------------------------------------------------------------------------
  // Locks — in-memory
  // ---------------------------------------------------------------------------

  async acquireLock(threadId: string, ttlMs: number): Promise<Lock | null> {
    this.cleanExpiredLocks();
    const existing = this.locks.get(threadId);
    if (existing && existing.expiresAt > Date.now()) return null;

    const lock: Lock = {
      threadId,
      token: crypto.randomUUID(),
      expiresAt: Date.now() + ttlMs,
    };
    // Reserve before awaiting so concurrent acquires in this process can't both win.
    this.locks.set(threadId, lock);
    const key = this.lockLeaseKey(threadId);
    if (key && !(await this.acquireSharedLease(key, lock.token, ttlMs))) {
      if (this.locks.get(threadId) === lock) this.locks.delete(threadId);
      return null;
    }
    return lock;
  }

  async releaseLock(lock: Lock): Promise<void> {
    const existing = this.locks.get(lock.threadId);
    if (existing && existing.token === lock.token) {
      this.locks.delete(lock.threadId);
    }
    const key = this.lockLeaseKey(lock.threadId);
    if (key) await this.withSharedLease(leases => leases.releaseLease(key, lock.token));
  }

  async extendLock(lock: Lock, ttlMs: number): Promise<boolean> {
    const existing = this.locks.get(lock.threadId);
    if (!existing || existing.token !== lock.token) return false;
    if (existing.expiresAt < Date.now()) {
      this.locks.delete(lock.threadId);
      return false;
    }
    const key = this.lockLeaseKey(lock.threadId);
    const renewed = key ? await this.withSharedLease(leases => leases.renewLease(key, lock.token, ttlMs)) : undefined;
    if (renewed === false) {
      this.locks.delete(lock.threadId);
      return false;
    }
    existing.expiresAt = Date.now() + ttlMs;
    return true;
  }

  async forceReleaseLock(threadId: string): Promise<void> {
    this.locks.delete(threadId);
    const key = this.lockLeaseKey(threadId);
    if (!key) return;
    await this.withSharedLease(async leases => {
      const owner = await leases.getLeaseOwner(key);
      if (owner) await leases.releaseLease(key, owner);
    });
  }

  // ---------------------------------------------------------------------------
  // Queue — in-memory (for concurrency strategies)
  // ---------------------------------------------------------------------------

  async enqueue(threadId: string, entry: QueueEntry, maxSize: number): Promise<number> {
    let queue = this.queues.get(threadId);
    if (!queue) {
      queue = [];
      this.queues.set(threadId, queue);
    }
    queue.push(entry);
    if (queue.length > maxSize) {
      queue.splice(0, queue.length - maxSize);
    }
    return queue.length;
  }

  async dequeue(threadId: string): Promise<QueueEntry | null> {
    const queue = this.queues.get(threadId);
    if (!queue || queue.length === 0) return null;
    return queue.shift()!;
  }

  async queueDepth(threadId: string): Promise<number> {
    return this.queues.get(threadId)?.length ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private cleanExpiredLocks(): void {
    const now = Date.now();
    for (const [id, lock] of this.locks) {
      if (lock.expiresAt <= now) this.locks.delete(id);
    }
  }

  /**
   * Drops expired copies now and then. A copy can outlive its use when another worker consumes the
   * shared value, so this worker never reads the key again.
   */
  private evictExpired(): void {
    const now = Date.now();
    if (now - this.lastEviction < EVICTION_INTERVAL_MS) return;
    this.lastEviction = now;
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.cache.delete(key);
    }
  }

  private liveEntry(key: string): CachedValue | undefined {
    const entry = this.cache.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Scoped per agent: two agents on one workspace each handle the same message. */
  private cacheKey(key: string): string {
    return `mastra:channels:v1:state:${JSON.stringify([this.getOwnerId?.() ?? null, key])}`;
  }

  /**
   * Run `fn` against the shared server cache for keys other workers may read.
   * Returns `undefined` for per-process keys, without a cache, or when it
   * fails: a cache outage falls back to per-process state rather than failing
   * the user's interaction, unless `rethrow` is set.
   */
  private async withSharedCache<T>(
    key: string,
    fn: (cache: MastraServerCache) => Promise<T>,
    { rethrow = false } = {},
  ): Promise<T | undefined> {
    if (!this.sharedCache || !SHARED_VALUE_PREFIXES.some(prefix => key.startsWith(prefix))) return undefined;
    try {
      return await fn(this.sharedCache);
    } catch (error) {
      if (rethrow) throw error;
      this.logger?.warn('Channel state cache failed; falling back to per-process state', { key, error });
      return undefined;
    }
  }

  private leaseKey(kind: 'claim' | 'lock', key: string): string {
    return `mastra:channels:v1:${kind}:${JSON.stringify([this.getOwnerId?.() ?? null, key])}`;
  }

  /** Shared lease key for callback-token locks; thread locks stay per process. */
  private lockLeaseKey(lockKey: string): string | undefined {
    return lockKey.startsWith(CALLBACK_TOKEN_PREFIX) ? this.leaseKey('lock', lockKey) : undefined;
  }

  /**
   * Run `fn` against the shared lease backend. Returns `undefined` without a
   * backend or when it fails: a lease outage falls back to per-process state
   * (a possible duplicate) rather than dropping the user's message.
   */
  private async withSharedLease<T>(fn: (leases: LeaseProvider) => Promise<T>): Promise<T | undefined> {
    if (!this.leaseProvider) return undefined;
    try {
      return await fn(this.leaseProvider);
    } catch (error) {
      this.logger?.warn('Channel lease backend failed; falling back to per-process state', { error });
      return undefined;
    }
  }

  private async acquireSharedLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const result = await this.withSharedLease(leases => leases.acquireLease(key, owner, ttlMs));
    return result?.acquired !== false;
  }

  /**
   * Claim stamp for write paths: when an owner id is known and the thread has
   * not been claimed yet, include `channel_ownerId` so the write adopts the
   * legacy thread. Read paths (`isSubscribed`) never claim.
   */
  private ownerStamp(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
    const ownerId = this.getOwnerId?.() ?? null;
    if (ownerId === null) return {};
    if (metadata && 'channel_ownerId' in metadata) return {};
    return { channel_ownerId: ownerId };
  }

  /**
   * Find a Mastra thread by its external (SDK) thread ID.
   * External thread IDs are stored in `channel_externalThreadId` metadata.
   *
   * When an owner id is available, the lookup is scoped per agent via the
   * `channel_ownerId` metadata key, with a legacy fallback that matches only
   * threads no agent has claimed yet. Threads claimed by a different agent
   * are never returned. Without an owner id the old unscoped behavior is
   * preserved.
   */
  private async findThreadByExternalId(externalThreadId: string) {
    const ownerId = this.getOwnerId?.() ?? null;

    if (ownerId === null) {
      const { threads } = await this.memoryStore.listThreads({
        filter: { metadata: { channel_externalThreadId: externalThreadId } },
        perPage: 1,
      });
      return threads[0] ?? null;
    }

    // Primary lookup: the thread scoped to this agent.
    const { threads: scoped } = await this.memoryStore.listThreads({
      filter: { metadata: { channel_externalThreadId: externalThreadId, channel_ownerId: ownerId } },
      perPage: 1,
    });
    if (scoped[0]) return scoped[0];

    // Legacy fallback: metadata filters match subsets, so this also returns
    // threads claimed by other agents - only unclaimed rows are usable.
    const { threads: candidates } = await this.memoryStore.listThreads({
      filter: { metadata: { channel_externalThreadId: externalThreadId } },
      perPage: 10,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    return (
      candidates.find(candidate => {
        const metadata = candidate.metadata ?? {};
        return !('channel_ownerId' in metadata);
      }) ?? null
    );
  }
}
