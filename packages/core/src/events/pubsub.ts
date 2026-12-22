import type { Event, EventCallback, SubscribeOptions } from './types';

/**
 * Delivery model for a PubSub implementation.
 *
 * - `pull`: consumers actively read from the broker (e.g. Redis Streams
 *   XREADGROUP, GCP Pub/Sub streamingPull, SQS ReceiveMessage). Mastra runs
 *   a long-lived `OrchestrationWorker` that owns a subscription loop.
 *
 * - `push`: events arrive without the consumer asking — either in-process
 *   (EventEmitter dispatching to a registered listener) or out-of-process
 *   (the broker POSTs to an HTTP endpoint, e.g. GCP Pub/Sub push, SNS,
 *   EventBridge). Mastra wires the workflow handler directly to the pubsub
 *   for in-process push, or relies on `POST /api/workers/events` for
 *   broker push delivered over HTTP.
 */
export type PubSubDeliveryMode = 'pull' | 'push';

/**
 * The event bus behind workflow execution, streams, signals, background tasks
 * and schedules.
 *
 * Mastra decides how to behave from the capability getters below
 * (`deliversAcrossProcesses`, `redeliversUnacked`, `supportedModes`, ...), never
 * from which transport class the instance is. An implementation states what its
 * transport does by overriding them.
 *
 * Evented workflows and evented agents can run on any implementation inside one
 * process. Running them on several processes needs a pubsub that redelivers
 * unacknowledged events and a workflows store with step guards. Evented agents
 * also need a server cache that every process shares.
 *
 * @see https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents
 */
export abstract class PubSub {
  abstract publish(
    topic: string,
    event: Omit<Event, 'id' | 'createdAt'>,
    options?: { localOnly?: boolean },
  ): Promise<void>;
  abstract subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void>;
  abstract unsubscribe(topic: string, cb: EventCallback): Promise<void>;
  /**
   * Drain any buffered or in-flight deliveries before resolving.
   *
   * Best-effort: a `flush()` that resolves successfully does not guarantee
   * every subscriber callback succeeded — implementations surface per-event
   * delivery errors via their configured logger rather than re-throwing,
   * so a single failed callback does not mask later cleanup work.
   */
  abstract flush(): Promise<void>;

  /**
   * Delete all retained state for a topic (cached history, persistent stream
   * entries, consumer groups) once no more events will be published to it.
   *
   * Called by run lifecycles (durable agents, the evented workflow engine)
   * when a run reaches a terminal state, so per-run topics don't accumulate
   * forever on transports that retain messages (e.g. Redis Streams).
   *
   * Default implementation is a no-op: transports that don't retain anything
   * per topic (e.g. plain EventEmitter delivery) have nothing to clear.
   *
   * Best-effort contract: implementations should not throw — callers invoke
   * this fire-and-forget at cleanup boundaries, so failures should be logged
   * by the implementation rather than rejected.
   *
   * @param topic - The topic whose retained state should be deleted
   */
  clearTopic(_topic: string): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Delete a single run's retained entries from a topic: every entry published
   * with `runId`. Used to drop a thread run's entries once storage holds it, so
   * retained transports (e.g. Redis Streams) stay bounded without touching
   * entries of other runs.
   *
   * Default implementation is a no-op: transports that don't retain anything
   * per topic have nothing to trim. Same best-effort contract as `clearTopic`.
   *
   * @param topic - The topic to trim
   * @param options.runId - The run whose entries to delete
   * @param options.producedBefore - Only delete entries whose `data.producedAt`
   *   is at or before this epoch ms and that aren't `data.pinned`. Used to drop
   *   the parts of a run that storage already holds while the run continues.
   * @param options.retainTerminalEvents - Preserve final run-completed, run-failed,
   *   and run-aborted events, plus run-registered authority metadata, so subscribers
   *   can recover outcomes without output and reject superseded executions.
   *   Completion events with status suspended are not final and may be trimmed.
   */
  trimTopic(
    _topic: string,
    _options: { runId: string; producedBefore?: number; retainTerminalEvents?: boolean },
  ): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Delivery modes this PubSub implementation supports.
   *
   * Defaults to `['pull']` for backward compatibility — third-party
   * implementations that don't override this property are treated as
   * pull-mode, which preserves today's behavior.
   *
   * Implementations that deliver events without an active read loop (e.g.
   * EventEmitter, GCP Pub/Sub push subscriptions) should declare `'push'`.
   * Implementations that support both modes should declare both.
   */
  get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return ['pull'];
  }

  /**
   * Whether this implementation honors `options.batch` on `subscribe()`
   * natively. Defaults to `false`.
   *
   * Implementations that integrate batching internally (e.g. against their
   * own broker retention or via an `AckHandleBuffer`) override this getter
   * and return `true`.
   */
  get supportsNativeBatching(): boolean {
    return false;
  }

  /**
   * Whether this implementation supports replay from a numeric event offset.
   * Defaults to `false`.
   */
  get supportsOffsets(): boolean {
    return false;
  }

  /**
   * Whether an event published here can reach a subscriber in another process.
   * Defaults to `true`, so an implementation is treated as a shared transport
   * unless it says otherwise: runs are fenced against other processes, and
   * shutdown detaches from the evented runs other processes may still execute
   * instead of stopping them.
   *
   * Return `false` only when every subscriber lives in the publishing process.
   * Mastra then skips that cross-process coordination.
   */
  get deliversAcrossProcesses(): boolean {
    return true;
  }

  /**
   * Whether a message delivered to a consumer that neither acks nor nacks it
   * (for example because its process died) is delivered again to a consumer of
   * the same group once the broker considers it abandoned. Defaults to `false`.
   *
   * Workflow recovery leaves the evented runs on such a pubsub to the broker:
   * the message of the step a dead worker held is redelivered, so no recovery
   * pass restarts the run.
   *
   * Evented workflows and agents that run on several processes need `true`
   * here. Without it, no other worker picks up the step a stopped worker held.
   */
  get redeliversUnacked(): boolean {
    return false;
  }

  /**
   * How many times one event is delivered (the first delivery included)
   * before a nacked event stops being redelivered. `undefined` when the
   * transport has no such cap or doesn't report it, `Infinity` when the cap
   * is disabled.
   *
   * Evented workflows fail a run on the transport's last delivery. When this
   * is `undefined` or not a finite number of at least 1, they fail it after 3
   * deliveries.
   */
  get maxDeliveryAttempts(): number | undefined {
    return undefined;
  }

  /**
   * Whether a subscriber that attaches after events were published on `topic`
   * can still read them (`getHistory`, a replaying subscribe). A publisher that
   * sends changes against its earlier events resends the whole state when it
   * can't. Defaults to {@link supportsOffsets}.
   * @internal
   */
  __replaysTopic(_topic: string): boolean {
    return this.supportsOffsets;
  }

  /**
   * Surface attempts to use an unsupported non-zero offset.
   * Implementations may override this hook to use their configured logger.
   */
  protected onUnsupportedOffset(offset: number): void {
    console.warn(`PubSub implementation does not support replay from offset ${offset}; falling back to full replay.`);
  }

  /**
   * Get historical events for a topic.
   * Default implementation returns empty array (no history support).
   * Override in implementations that support event caching.
   *
   * @param topic - The topic to get history for
   * @param offset - Starting index (0-based), defaults to 0
   * @returns Array of events from the specified index
   */
  getHistory(_topic: string, _offset?: number): Promise<Event[]> {
    return Promise.resolve([]);
  }

  /**
   * Subscribe to a topic with automatic replay of cached events.
   * First replays any cached history, then subscribes to live events.
   * Default implementation falls back to regular subscribe (no replay).
   * Override in implementations that support event caching.
   *
   * @param topic - The topic to subscribe to
   * @param cb - Callback invoked for each event (both cached and live)
   */
  subscribeWithReplay(topic: string, cb: EventCallback): Promise<void> {
    return this.subscribe(topic, cb);
  }

  /**
   * Subscribe to a topic with replay starting from a specific index.
   * This is more efficient than full replay when the client knows their last position.
   * Default implementation falls back to subscribeWithReplay (full replay).
   * Override in implementations that support indexed event caching.
   *
   * @param topic - The topic to subscribe to
   * @param offset - Start replaying from this index (0-based)
   * @param cb - Callback invoked for each event
   */
  subscribeFromOffset(topic: string, offset: number, cb: EventCallback): Promise<void> {
    if (offset !== 0 && !this.supportsOffsets) {
      this.onUnsupportedOffset(offset);
    }
    return this.subscribeWithReplay(topic, cb);
  }

  /**
   * The underlying delivery transport, unwrapped through decorators.
   *
   * Decorators that delegate delivery (e.g. `CachingPubSub`) override this to
   * return their inner's raw bus. The `mastra.pubsub` proxy forwards the call
   * to its target, so it also unwraps transparently. Used to detect when two
   * PubSub references are backed by the same transport (e.g. an agent's custom
   * pubsub that is also the Mastra-level bus) so a bridge between them doesn't
   * double-deliver.
   * @internal
   */
  __rawBus(): PubSub {
    return this;
  }

  /**
   * Identity probe that sees through binding decorators.
   *
   * The `mastra.pubsub` proxy binds every method to its target, so calling
   * `__self()` on the proxy returns the underlying PubSub instance. Used where
   * reference equality must hold across the proxy (e.g. `CachingPubSub`
   * refusing to follow itself). Unlike `__rawBus`, this does NOT unwrap
   * delegating decorators — a `CachingPubSub` returns itself, not its inner.
   * @internal
   */
  __self(): PubSub {
    return this;
  }
}

/**
 * Distributed leasing capability, separate from event delivery (`PubSub`).
 *
 * Used by the signals layer to elect a single owner across multiple
 * processes (e.g. serverless invocations) for a given resource — most
 * commonly a thread-key, where the owner is the process that will wake
 * and run the agent stream.
 *
 * Leasing is a distinct concern from pub/sub: a backend only implements
 * this when it can genuinely coordinate a lock (Redis via SET-NX, an
 * in-memory map for single-process). Backends that cannot lease simply do
 * not implement `LeaseProvider`; the signals runtime feature-detects and
 * falls back to {@link NoopLeaseProvider} (always-win / no-op), preserving
 * single-process behavior.
 *
 * Thread leases, one use of this interface, are legacy. Durable and evented
 * agents coordinate threads through memory storage instead. Thread leases
 * remain for plain agents and for setups that storage coordination doesn't
 * support yet. The interface itself is not legacy: it also holds a durable
 * run's claim when the workflows store can't fence run writes, and the claim
 * on an idle thread that `claimThreadOwnership()` takes.
 */
export interface LeaseProvider {
  /**
   * Atomically try to acquire a lease on a key.
   *
   * Returns `{ acquired: true, owner }` if the caller claimed the lease,
   * or `{ acquired: false, owner }` where `owner` is the current holder
   * (so the caller can route follow-up work to them). `owner` may be
   * `undefined` if the holder could not be read (rare).
   *
   * @param key - The lease key (e.g. thread key)
   * @param owner - Identifier for the owner (e.g. runId) — used so the
   *   same owner can call `acquireLease` idempotently and renew/release.
   * @param ttlMs - Time-to-live in milliseconds for the lease
   */
  acquireLease(key: string, owner: string, ttlMs: number): Promise<{ acquired: boolean; owner?: string }>;

  /**
   * Read the current owner of a lease, or `undefined` if no lease is held.
   */
  getLeaseOwner(key: string): Promise<string | undefined>;

  /**
   * Release a lease. No-op if the caller is not the current owner
   * (implementations should atomically check ownership before releasing
   * to avoid clobbering a renewal that happened concurrently).
   */
  releaseLease(key: string, owner: string): Promise<void>;

  /**
   * Renew an existing lease owned by `owner`, extending its TTL.
   *
   * Returns `true` if the renewal succeeded (caller still owns it),
   * `false` if the lease was lost (TTL expired or another owner took it).
   */
  renewLease(key: string, owner: string, ttlMs: number): Promise<boolean>;

  /**
   * Atomically hand a held lease from `fromOwner` to `toOwner`, refreshing
   * its TTL, without ever releasing the key in between.
   *
   * This is the gap-free primitive used when one owner finishes but a
   * follow-up owner must take over the *same* lease key immediately (e.g. a
   * thread run completes and a queued follow-up run drains on the same
   * thread). A naive release-then-acquire would briefly leave the key empty,
   * letting a racing process win the freed lease and start a competing run.
   *
   * Returns `true` if `fromOwner` still held the lease and ownership moved to
   * `toOwner`; `false` if the lease was already lost (expired or taken by a
   * third owner), in which case the caller should fall back to a fresh
   * `acquireLease`.
   *
   * Backends that cannot perform this atomically must still implement it —
   * as a best-effort `releaseLease(from)` followed by `acquireLease(to)` — and
   * document that the swap is non-atomic (a racing process can win the key in
   * the gap). Keeping it required means callers have a single code path and the
   * atomicity guarantee is an explicit per-backend decision rather than a
   * silent caller-side fallback.
   */
  transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number): Promise<boolean>;

  /**
   * Optional. Returns `true` when `error`, thrown by one of the methods above,
   * proves the backend is refusing every client, not just this one (e.g. Redis
   * replaying its dataset after a restart answers `LOADING` to everybody). No
   * other owner can be granted a lease meanwhile, so a caller whose lease
   * lapsed may keep waiting for the backend instead of treating it as lost.
   * Any other error, including a connection failure that may affect only this
   * caller, must return `false`.
   */
  isUnavailableToAll?(error: unknown): boolean;
}

/**
 * Duck-typed check for whether a value implements {@link LeaseProvider}.
 *
 * Uses structural detection rather than `instanceof` so it works across
 * package boundaries (e.g. a separately-published pubsub backend resolving
 * a different copy of `@mastra/core`).
 */
export function isLeaseProvider(value: unknown): value is LeaseProvider {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  const candidate = value as Partial<LeaseProvider>;
  return (
    typeof candidate.acquireLease === 'function' &&
    typeof candidate.getLeaseOwner === 'function' &&
    typeof candidate.releaseLease === 'function' &&
    typeof candidate.renewLease === 'function' &&
    typeof candidate.transferLease === 'function'
  );
}

/**
 * Resolve the lease backend behind a pubsub. `CachingPubSub` exposes its
 * inner's capability through `getLeaseProvider()`; backends without leasing
 * fall back to the always-win {@link NoopLeaseProvider}.
 */
export function resolveLeaseProvider(pubsub: PubSub | undefined): LeaseProvider {
  if (!pubsub) return NoopLeaseProvider;
  const unwrap = (pubsub as { getLeaseProvider?: () => LeaseProvider | undefined }).getLeaseProvider;
  if (typeof unwrap === 'function') return unwrap.call(pubsub) ?? NoopLeaseProvider;
  return isLeaseProvider(pubsub) ? pubsub : NoopLeaseProvider;
}

/**
 * Always-win / no-op {@link LeaseProvider}. Used by the signals runtime
 * when the configured pubsub does not implement `LeaseProvider` — this
 * preserves single-process behavior where every caller "wins" its own
 * lease race and release/renew are inert.
 */
export const NoopLeaseProvider: LeaseProvider = {
  acquireLease(_key: string, owner: string, _ttlMs: number): Promise<{ acquired: boolean; owner?: string }> {
    return Promise.resolve({ acquired: true, owner });
  },
  getLeaseOwner(_key: string): Promise<string | undefined> {
    return Promise.resolve(undefined);
  },
  releaseLease(_key: string, _owner: string): Promise<void> {
    return Promise.resolve();
  },
  renewLease(_key: string, _owner: string, _ttlMs: number): Promise<boolean> {
    return Promise.resolve(true);
  },
  transferLease(_key: string, _fromOwner: string, _toOwner: string, _ttlMs: number): Promise<boolean> {
    // Single-process: there is no competing holder, so the handoff always
    // "succeeds" — the next owner is free to proceed.
    return Promise.resolve(true);
  },
};
