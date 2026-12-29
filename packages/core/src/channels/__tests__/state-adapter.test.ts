import { describe, it, expect, beforeEach, vi } from 'vitest';

import { InMemoryServerCache } from '../../cache/inmemory';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { LeaseProvider } from '../../events/pubsub';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import { MastraStateAdapter } from '../state-adapter';

describe('MastraStateAdapter', () => {
  let adapter: MastraStateAdapter;
  let memoryStore: InMemoryMemory;
  let db: InMemoryDB;

  beforeEach(async () => {
    db = new InMemoryDB();
    memoryStore = new InMemoryMemory({ db });
    adapter = new MastraStateAdapter(memoryStore);
    await adapter.connect();
  });

  describe('connection', () => {
    it('connects and disconnects', async () => {
      // Already connected in beforeEach
      await adapter.disconnect();
      // After disconnect, reconnect should work
      await adapter.connect();
    });
  });

  describe('subscriptions (persisted via thread metadata)', () => {
    const externalThreadId = 'discord:guild1:channel1:thread1';

    beforeEach(async () => {
      // Create a Mastra thread mapped to the external thread
      await memoryStore.saveThread({
        thread: {
          id: 'mastra-thread-1',
          title: 'Test thread',
          resourceId: 'discord:user1',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: {
            channel_platform: 'discord',
            channel_externalThreadId: externalThreadId,
            channel_externalChannelId: 'discord:guild1:channel1',
          },
        },
      });
    });

    it('warns and does nothing when subscribing to an unmapped thread', async () => {
      const warn = vi.fn();
      const loggedAdapter = new MastraStateAdapter(memoryStore, undefined, { warn } as any);
      await expect(loggedAdapter.subscribe('discord:guild1:channel1:unknown')).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('subscribeThread');

      await loggedAdapter.subscribe(externalThreadId);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('subscribes to a thread and persists in metadata', async () => {
      expect(await adapter.isSubscribed(externalThreadId)).toBe(false);
      await adapter.subscribe(externalThreadId);
      expect(await adapter.isSubscribed(externalThreadId)).toBe(true);

      // Verify it's actually persisted in thread metadata
      const thread = await memoryStore.getThreadById({ threadId: 'mastra-thread-1' });
      expect((thread?.metadata as Record<string, unknown>)?.channel_subscribed).toBe('true');
    });

    it('unsubscribes from a thread', async () => {
      await adapter.subscribe(externalThreadId);
      expect(await adapter.isSubscribed(externalThreadId)).toBe(true);

      await adapter.unsubscribe(externalThreadId);
      expect(await adapter.isSubscribed(externalThreadId)).toBe(false);
    });

    it.each(['subscribe', 'unsubscribe'] as const)(
      '%s keeps metadata another writer added after the thread was looked up',
      async method => {
        // The reply tool records its calls on the same thread metadata. A write that
        // lands between the lookup and the subscription update must survive it.
        await memoryStore.updateThreadMetadata({
          id: 'mastra-thread-1',
          update: () => ({ mastra__channelReplies: ['run-0:call-0'] }),
        });
        const listThreads = memoryStore.listThreads.bind(memoryStore);
        vi.spyOn(memoryStore, 'listThreads').mockImplementationOnce(async args => {
          const stale = await listThreads(args);
          await memoryStore.updateThreadMetadata({
            id: 'mastra-thread-1',
            update: () => ({ mastra__channelReplies: ['run-0:call-0', 'run-1:call-1'] }),
          });
          return stale;
        });

        await adapter[method](externalThreadId);

        const thread = await memoryStore.getThreadById({ threadId: 'mastra-thread-1' });
        expect(thread?.metadata).toMatchObject({
          mastra__channelReplies: ['run-0:call-0', 'run-1:call-1'],
          channel_subscribed: method === 'subscribe' ? 'true' : 'false',
        });
      },
    );

    it('returns false for unknown thread IDs', async () => {
      expect(await adapter.isSubscribed('unknown:thread')).toBe(false);
    });

    it('survives adapter recreation (simulating restart)', async () => {
      await adapter.subscribe(externalThreadId);
      expect(await adapter.isSubscribed(externalThreadId)).toBe(true);

      // Create a new adapter instance (simulating server restart)
      const newAdapter = new MastraStateAdapter(memoryStore);
      await newAdapter.connect();

      // Subscription should still be there since it's in storage
      expect(await newAdapter.isSubscribed(externalThreadId)).toBe(true);
    });
  });

  describe('cache (in-memory)', () => {
    it('stores and retrieves values', async () => {
      await adapter.set('key1', { hello: 'world' });
      expect(await adapter.get('key1')).toEqual({ hello: 'world' });
    });

    it('returns null for missing keys', async () => {
      expect(await adapter.get('missing')).toBeNull();
    });

    it('respects TTL', async () => {
      await adapter.set('ttl-key', 'value', 1); // 1ms TTL
      await new Promise(r => setTimeout(r, 5));
      expect(await adapter.get('ttl-key')).toBeNull();
    });

    it('setIfNotExists only sets if key is absent', async () => {
      expect(await adapter.setIfNotExists('new-key', 'first')).toBe(true);
      expect(await adapter.setIfNotExists('new-key', 'second')).toBe(false);
      expect(await adapter.get('new-key')).toBe('first');
    });

    it('setIfNotExists replaces expired keys', async () => {
      await adapter.set('exp-key', 'old', 1);
      await new Promise(r => setTimeout(r, 5));
      expect(await adapter.setIfNotExists('exp-key', 'new')).toBe(true);
      expect(await adapter.get('exp-key')).toBe('new');
    });

    it('deletes keys', async () => {
      await adapter.set('del-key', 'value');
      await adapter.delete('del-key');
      expect(await adapter.get('del-key')).toBeNull();
    });
  });

  describe('lists (in-memory)', () => {
    it('appends and retrieves list values', async () => {
      await adapter.appendToList('list1', 'a');
      await adapter.appendToList('list1', 'b');
      await adapter.appendToList('list1', 'c');
      expect(await adapter.getList('list1')).toEqual(['a', 'b', 'c']);
    });

    it('trims to maxLength keeping newest', async () => {
      await adapter.appendToList('list2', 'a', { maxLength: 2 });
      await adapter.appendToList('list2', 'b', { maxLength: 2 });
      await adapter.appendToList('list2', 'c', { maxLength: 2 });
      expect(await adapter.getList('list2')).toEqual(['b', 'c']);
    });

    it('returns empty array for missing list', async () => {
      expect(await adapter.getList('missing')).toEqual([]);
    });

    it('respects TTL on lists', async () => {
      await adapter.appendToList('ttl-list', 'a', { ttlMs: 1 });
      await new Promise(r => setTimeout(r, 5));
      expect(await adapter.getList('ttl-list')).toEqual([]);
    });
  });

  describe('locks (in-memory)', () => {
    it('acquires and releases locks', async () => {
      const lock = await adapter.acquireLock('thread-1', 10000);
      expect(lock).not.toBeNull();
      expect(lock!.threadId).toBe('thread-1');

      await adapter.releaseLock(lock!);

      // Can acquire again after release
      const lock2 = await adapter.acquireLock('thread-1', 10000);
      expect(lock2).not.toBeNull();
    });

    it('prevents double-locking', async () => {
      await adapter.acquireLock('thread-1', 10000);
      const lock2 = await adapter.acquireLock('thread-1', 10000);
      expect(lock2).toBeNull();
    });

    it('allows locking after expiry', async () => {
      await adapter.acquireLock('thread-1', 1); // 1ms TTL
      await new Promise(r => setTimeout(r, 5));
      const lock2 = await adapter.acquireLock('thread-1', 10000);
      expect(lock2).not.toBeNull();
    });

    it('extends lock TTL', async () => {
      const lock = await adapter.acquireLock('thread-1', 10000);
      const extended = await adapter.extendLock(lock!, 20000);
      expect(extended).toBe(true);
    });

    it('fails to extend with wrong token', async () => {
      await adapter.acquireLock('thread-1', 10000);
      const fakeLock = { threadId: 'thread-1', token: 'wrong-token', expiresAt: 0 };
      const extended = await adapter.extendLock(fakeLock, 20000);
      expect(extended).toBe(false);
    });

    it('force-releases locks regardless of token', async () => {
      await adapter.acquireLock('thread-1', 10000);
      await adapter.forceReleaseLock('thread-1');
      const lock2 = await adapter.acquireLock('thread-1', 10000);
      expect(lock2).not.toBeNull();
    });

    it('releaseLock is a no-op if token does not match', async () => {
      const lock = await adapter.acquireLock('thread-1', 10000);
      const fakeLock = { threadId: 'thread-1', token: 'wrong', expiresAt: 0 };
      await adapter.releaseLock(fakeLock);
      // Original lock should still be active
      const lock2 = await adapter.acquireLock('thread-1', 10000);
      expect(lock2).toBeNull();
      // Clean up
      await adapter.releaseLock(lock!);
    });
  });

  describe('queue operations', () => {
    const makeEntry = (text: string) =>
      ({
        enqueuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        message: { id: text, text, author: { userId: 'u1' } },
      }) as any;

    it('enqueue returns the queue length', async () => {
      const len1 = await adapter.enqueue('thread-1', makeEntry('a'), 10);
      expect(len1).toBe(1);
      const len2 = await adapter.enqueue('thread-1', makeEntry('b'), 10);
      expect(len2).toBe(2);
    });

    it('dequeue returns entries in FIFO order', async () => {
      await adapter.enqueue('thread-1', makeEntry('first'), 10);
      await adapter.enqueue('thread-1', makeEntry('second'), 10);

      const entry1 = await adapter.dequeue('thread-1');
      expect(entry1?.message.text).toBe('first');
      const entry2 = await adapter.dequeue('thread-1');
      expect(entry2?.message.text).toBe('second');
    });

    it('dequeue returns null for empty queue', async () => {
      const entry = await adapter.dequeue('thread-1');
      expect(entry).toBeNull();
    });

    it('queueDepth returns the number of queued entries', async () => {
      expect(await adapter.queueDepth('thread-1')).toBe(0);
      await adapter.enqueue('thread-1', makeEntry('a'), 10);
      expect(await adapter.queueDepth('thread-1')).toBe(1);
      await adapter.dequeue('thread-1');
      expect(await adapter.queueDepth('thread-1')).toBe(0);
    });

    it('enqueue trims oldest entries when exceeding maxSize', async () => {
      await adapter.enqueue('thread-1', makeEntry('a'), 2);
      await adapter.enqueue('thread-1', makeEntry('b'), 2);
      await adapter.enqueue('thread-1', makeEntry('c'), 2);

      expect(await adapter.queueDepth('thread-1')).toBe(2);
      const entry = await adapter.dequeue('thread-1');
      expect(entry?.message.text).toBe('b');
    });

    it('queues are isolated per thread', async () => {
      await adapter.enqueue('thread-1', makeEntry('a'), 10);
      await adapter.enqueue('thread-2', makeEntry('b'), 10);

      expect(await adapter.queueDepth('thread-1')).toBe(1);
      expect(await adapter.queueDepth('thread-2')).toBe(1);

      const entry1 = await adapter.dequeue('thread-1');
      expect(entry1?.message.text).toBe('a');
      const entry2 = await adapter.dequeue('thread-2');
      expect(entry2?.message.text).toBe('b');
    });
  });

  describe('per-agent subscription scoping', () => {
    // Telegram private chats use the user's own id as the chat id, so two
    // bots DMing the same user share the exact same external thread id.
    const externalThreadId = 'telegram:12345678';

    function legacyMetadata() {
      return {
        channel_platform: 'telegram',
        channel_externalThreadId: externalThreadId,
        channel_externalChannelId: 'telegram:12345678',
      };
    }

    async function seedThread(id: string, metadata: Record<string, unknown>) {
      await memoryStore.saveThread({
        thread: {
          id,
          title: 'Test thread',
          resourceId: `telegram:user-${id}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata,
        },
      });
    }

    it('does not leak a subscription from one bot to another sharing the same storage (#17037)', async () => {
      await seedThread('shared-legacy', legacyMetadata());

      const botAAdapter = new MastraStateAdapter(memoryStore, () => 'bot-a');
      const botBAdapter = new MastraStateAdapter(memoryStore, () => 'bot-b');
      await botAAdapter.connect();
      await botBAdapter.connect();

      await botAAdapter.subscribe(externalThreadId);

      expect(await botAAdapter.isSubscribed(externalThreadId)).toBe(true);
      expect(await botBAdapter.isSubscribed(externalThreadId)).toBe(false);
    });

    it('subscribe claims an unclaimed legacy thread by stamping the owner id', async () => {
      await seedThread('unclaimed-legacy', legacyMetadata());

      const botAAdapter = new MastraStateAdapter(memoryStore, () => 'bot-a');
      await botAAdapter.connect();
      await botAAdapter.subscribe(externalThreadId);

      const thread = await memoryStore.getThreadById({ threadId: 'unclaimed-legacy' });
      expect(thread?.metadata).toMatchObject({
        ...legacyMetadata(),
        channel_subscribed: 'true',
        channel_ownerId: 'bot-a',
      });
    });

    it('resolves only the thread scoped to its own agent id', async () => {
      await seedThread('thread-a', { ...legacyMetadata(), channel_ownerId: 'bot-a', channel_subscribed: 'true' });
      await seedThread('thread-b', { ...legacyMetadata(), channel_ownerId: 'bot-b' });

      const botAAdapter = new MastraStateAdapter(memoryStore, () => 'bot-a');
      const botBAdapter = new MastraStateAdapter(memoryStore, () => 'bot-b');
      await botAAdapter.connect();
      await botBAdapter.connect();

      expect(await botAAdapter.isSubscribed(externalThreadId)).toBe(true);
      expect(await botBAdapter.isSubscribed(externalThreadId)).toBe(false);

      // Bot B subscribing touches only its own thread.
      await botBAdapter.subscribe(externalThreadId);
      const threadA = await memoryStore.getThreadById({ threadId: 'thread-a' });
      const threadB = await memoryStore.getThreadById({ threadId: 'thread-b' });
      expect((threadB?.metadata as Record<string, unknown>)?.channel_subscribed).toBe('true');
      expect(threadA?.metadata).toMatchObject({ channel_ownerId: 'bot-a', channel_subscribed: 'true' });
    });

    it('keeps unscoped behavior for adapters constructed without an owner getter', async () => {
      await seedThread('claimed-by-someone', {
        ...legacyMetadata(),
        channel_ownerId: 'bot-a',
        channel_subscribed: 'true',
      });

      const legacyAdapter = new MastraStateAdapter(memoryStore);
      await legacyAdapter.connect();

      // Old behavior: any thread with the external id matches, claimed or not.
      expect(await legacyAdapter.isSubscribed(externalThreadId)).toBe(true);
    });

    it('keeps unscoped behavior when the owner getter returns null', async () => {
      await seedThread('claimed-by-someone', {
        ...legacyMetadata(),
        channel_ownerId: 'bot-a',
        channel_subscribed: 'true',
      });

      const unboundAdapter = new MastraStateAdapter(memoryStore, () => null);
      await unboundAdapter.connect();

      expect(await unboundAdapter.isSubscribed(externalThreadId)).toBe(true);
    });
  });

  describe('shared leases across workers', () => {
    function workers(leases: LeaseProvider = new EventEmitterPubSub()) {
      return [
        new MastraStateAdapter(memoryStore, () => 'bot', undefined, leases),
        new MastraStateAdapter(memoryStore, () => 'bot', undefined, leases),
      ] as const;
    }

    it('grants a one-shot claim to exactly one worker until it expires', async () => {
      const [a, b] = workers();
      const claims = await Promise.all([
        a.setIfNotExists('dedupe:slack:1', true, 50),
        b.setIfNotExists('dedupe:slack:1', true, 50),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      // The winner retrying is still a duplicate.
      expect(await a.setIfNotExists('dedupe:slack:1', true, 50)).toBe(false);
      expect(await b.setIfNotExists('dedupe:slack:1', true, 50)).toBe(false);

      await new Promise(resolve => setTimeout(resolve, 80));
      expect(await b.setIfNotExists('dedupe:slack:1', true, 50)).toBe(true);
    });

    it('holds a button callback lock across workers until it is released', async () => {
      const [a, b] = workers();
      const lock = await a.acquireLock('chat:callback:tok', 5000);
      expect(lock).not.toBeNull();
      expect(await b.acquireLock('chat:callback:tok', 5000)).toBeNull();
      expect(await a.extendLock(lock!, 5000)).toBe(true);

      await a.releaseLock(lock!);
      const next = await b.acquireLock('chat:callback:tok', 5000);
      expect(next).not.toBeNull();

      // Force-released and taken by another worker: the old holder cannot extend.
      await a.forceReleaseLock('chat:callback:tok');
      const stolen = await a.acquireLock('chat:callback:tok', 5000);
      expect(stolen).not.toBeNull();
      expect(await b.extendLock(next!, 5000)).toBe(false);
    });

    it('keeps thread locks per process, since only the local holder drains queued messages', async () => {
      const [a, b] = workers();
      const lock = await a.acquireLock('slack:C1:1', 5000);
      expect(lock).not.toBeNull();
      await a.enqueue('slack:C1:1', { message: 'queued on a' } as any, 10);

      // b can't drain a's queue, so it must not be locked out of its own messages.
      expect(await b.acquireLock('slack:C1:1', 5000)).not.toBeNull();
      expect(await a.acquireLock('slack:C1:1', 5000)).toBeNull();
    });

    it('falls back to per-process state when the lease backend errors', async () => {
      const failing = new EventEmitterPubSub();
      vi.spyOn(failing, 'acquireLease').mockRejectedValue(new Error('redis down'));
      const warn = vi.fn();
      const worker = new MastraStateAdapter(memoryStore, () => 'bot', { warn } as any, failing);

      expect(await worker.setIfNotExists('dedupe:slack:1', true, 5000)).toBe(true);
      expect(await worker.setIfNotExists('dedupe:slack:1', true, 5000)).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('shared values across workers', () => {
    function workers(cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 }), logger?: any) {
      return [
        new MastraStateAdapter(memoryStore, () => 'bot', logger, undefined, cache),
        new MastraStateAdapter(memoryStore, () => 'bot', logger, undefined, cache),
      ] as const;
    }

    it('reads modal context another worker wrote, and forgets it once deleted there', async () => {
      const [a, b] = workers();
      await a.set('modal-context:slack:ctx', { callbackUrl: 'https://cb' }, 60_000);
      expect(await b.get('modal-context:slack:ctx')).toEqual({ callbackUrl: 'https://cb' });

      await b.delete('modal-context:slack:ctx');
      expect(await a.get('modal-context:slack:ctx')).toBeNull();
    });

    it('drops its copy of a value another worker consumed once it expires, without reading it again', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const [a, b] = workers();
        await a.set('tool-card:slack:C1:1:run-1:call-1', { messageId: 'm1' }, 60_000);
        await a.set('thread-state:slack:C1:1', { step: 1 }, 10 * 60_000);
        await b.delete('tool-card:slack:C1:1:run-1:call-1');
        const copies = (a as any).cache as Map<string, unknown>;

        vi.advanceTimersByTime(2 * 60_000);
        await a.set('modal-context:slack:other', {}, 60_000);

        expect(copies.has('tool-card:slack:C1:1:run-1:call-1')).toBe(false);
        // Still live, so it still answers this worker's reads if the cache fails.
        expect(copies.has('thread-state:slack:C1:1')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps turn tracking per process, since it is polled while a run streams', async () => {
      const cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 });
      const get = vi.spyOn(cache, 'get');
      const [a, b] = workers(cache);
      await a.set('active-turn:slack:C1:1', 'turn-1', 60_000);

      expect(await a.get('active-turn:slack:C1:1')).toBe('turn-1');
      expect(await b.get('active-turn:slack:C1:1')).toBeNull();
      expect(get).not.toHaveBeenCalled();
    });

    it('falls back to per-process values and warns when the cache fails', async () => {
      const cache = new InMemoryServerCache();
      vi.spyOn(cache, 'set').mockRejectedValue(new Error('cache down'));
      vi.spyOn(cache, 'get').mockRejectedValue(new Error('cache down'));
      const warn = vi.fn();
      const [a] = workers(cache, { warn });

      await a.set('thread-state:slack:C1:1', { step: 2 }, 60_000);

      expect(await a.get('thread-state:slack:C1:1')).toEqual({ step: 2 });
      expect(warn).toHaveBeenCalledWith(
        'Channel state cache failed; falling back to per-process state',
        expect.objectContaining({ key: 'thread-state:slack:C1:1' }),
      );
    });

    it('keeps a fallback write over the stale shared value once the cache recovers', async () => {
      const cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 });
      const [a] = workers(cache, { warn: vi.fn() });
      await a.set('thread-state:slack:C1:1', { step: 1 }, 60_000);

      vi.spyOn(cache, 'set').mockRejectedValueOnce(new Error('cache down'));
      await a.set('thread-state:slack:C1:1', { step: 2 }, 60_000);

      expect(await a.get('thread-state:slack:C1:1')).toEqual({ step: 2 });
    });

    it("answers this worker's reads from its own write when a later cache read fails", async () => {
      const cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 });
      const [a] = workers(cache, { warn: vi.fn() });
      await a.set('modal-context:slack:ctx', { callbackUrl: 'https://cb' }, 60_000);

      vi.spyOn(cache, 'get').mockRejectedValueOnce(new Error('cache down'));
      expect(await a.get('modal-context:slack:ctx')).toEqual({ callbackUrl: 'https://cb' });
    });

    it('fails consuming a button callback token when the shared delete fails', async () => {
      const cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 });
      const [a, b] = workers(cache, { warn: vi.fn() });
      await a.set('chat:callback:tok', { url: 'https://cb' }, 60_000);

      vi.spyOn(cache, 'delete').mockRejectedValueOnce(new Error('cache down'));
      await expect(a.delete('chat:callback:tok')).rejects.toThrow('cache down');
      // Other state still falls back quietly.
      vi.spyOn(cache, 'delete').mockRejectedValueOnce(new Error('cache down'));
      await expect(a.delete('modal-context:slack:ctx')).resolves.toBeUndefined();
      expect(await b.get('chat:callback:tok')).toEqual({ url: 'https://cb' });
    });

    it("fails reading a button callback token another worker consumed when this worker's cache read fails", async () => {
      const cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 });
      const [a, b] = workers(cache, { warn: vi.fn() });
      await a.set('chat:callback:tok', { url: 'https://cb' }, 60_000);
      await b.delete('chat:callback:tok');

      vi.spyOn(cache, 'get').mockRejectedValueOnce(new Error('cache down'));
      await expect(a.get('chat:callback:tok')).rejects.toThrow('cache down');
      expect(await a.get('chat:callback:tok')).toBeNull();
    });

    it('reads back a conditional write to a shared key, which only this worker holds', async () => {
      const cache = new InMemoryServerCache({ maxSize: 10_000, ttlMs: 0 });
      const [a] = workers(cache);
      expect(await a.setIfNotExists('thread-state:slack:C1:1', { step: 1 }, 60_000)).toBe(true);
      expect(await a.get('thread-state:slack:C1:1')).toEqual({ step: 1 });
      expect(await a.setIfNotExists('thread-state:slack:C1:1', { step: 2 }, 60_000)).toBe(false);
      expect(await a.get('thread-state:slack:C1:1')).toEqual({ step: 1 });
    });
  });

  describe('per-process claims and locks without a lease backend', () => {
    it('grants concurrent claims for one key to exactly one caller', async () => {
      const claims = await Promise.all([
        adapter.setIfNotExists('dedupe:slack:1', true, 5000),
        adapter.setIfNotExists('dedupe:slack:1', true, 5000),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(1);
    });

    it('grants concurrent locks for one thread to exactly one caller', async () => {
      const locks = await Promise.all([
        adapter.acquireLock('slack:C1:1', 5000),
        adapter.acquireLock('slack:C1:1', 5000),
      ]);
      expect(locks.filter(Boolean)).toHaveLength(1);
    });
  });
});
