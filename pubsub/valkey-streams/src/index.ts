import { PubSub, streamTopicIdleTtlMs } from '@mastra/core/events';
import type { Event, EventCallback, LeaseProvider, PubSubDeliveryMode, SubscribeOptions } from '@mastra/core/events';
import { createClient } from './client.js';
import type { ValkeyClientOptions, ValkeyClientType } from './client.js';

/** Page size for the reclaim loop's XPENDING scan and the max entries claimed per tick. */
const RECLAIM_PAGE_SIZE = 100;
const DEFAULT_STREAM_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Page size for replaying existing entries to a fan-out subscriber joining a shared reader. */
const REPLAY_PAGE_SIZE = 500;

/**
 * Heartbeat: reset a pending entry's idle time only if this consumer still
 * owns it, so a late heartbeat never takes an entry back from a sibling.
 * KEYS[1] stream, ARGV[1] group, ARGV[2] consumer, ARGV[3] entry id
 */
const EXTEND_IF_OWNED_SCRIPT = `
  local pending = redis.call("XPENDING", KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
  if #pending == 0 or pending[1][2] ~= ARGV[2] then
    return 0
  end
  redis.call("XCLAIM", KEYS[1], ARGV[1], ARGV[2], 0, ARGV[3], "JUSTID")
  return 1
`;

/**
 * Atomically nack a pending entry only if it is still owned by the given
 * consumer. Returns 1 if this consumer owned it and it was settled, 0 if the
 * entry was not pending for this consumer (acked, or claimed by a sibling).
 *
 * KEYS[1] stream key
 * ARGV[1] group, ARGV[2] consumer, ARGV[3] stream entry id,
 * ARGV[4] republish payload ('' = drop without republish),
 * ARGV[5] stream idle TTL in ms (0 = none),
 * ARGV[6] approximate MAXLEN trim (0 = no trim)
 */
const NACK_IF_OWNED_SCRIPT = `
  local pending = redis.call("XPENDING", KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
  if #pending == 0 or pending[1][2] ~= ARGV[2] then
    return 0
  end
  if ARGV[4] ~= "" then
    if tonumber(ARGV[6]) > 0 then
      redis.call("XADD", KEYS[1], "MAXLEN", "~", ARGV[6], "*", "event", ARGV[4])
    else
      redis.call("XADD", KEYS[1], "*", "event", ARGV[4])
    end
    if tonumber(ARGV[5]) > 0 then
      redis.call("PEXPIRE", KEYS[1], ARGV[5])
    end
  end
  redis.call("XACK", KEYS[1], ARGV[1], ARGV[3])
  return 1
`;

/**
 * Reclaim: claim idle entries for this consumer and return each one with its
 * delivery count, read in the same atomic step as the claim. A count listed
 * before the claim can be stale: a sibling may have claimed the entry since,
 * and if the entry then went idle again the claim still succeeds.
 * KEYS[1] stream, ARGV[1] group, ARGV[2] consumer, ARGV[3] min idle ms,
 * ARGV[4..] entry ids. Returns `{id, fields, deliveries}` per claimed entry,
 * where `deliveries` includes this claim. Trimmed entries are left out.
 */
const CLAIM_WITH_DELIVERIES_SCRIPT = `
  local claimed = redis.call("XCLAIM", KEYS[1], ARGV[1], ARGV[2], ARGV[3], unpack(ARGV, 4))
  local out = {}
  for _, entry in ipairs(claimed) do
    if entry then
      local pending = redis.call("XPENDING", KEYS[1], ARGV[1], entry[1], entry[1], 1)
      out[#out + 1] = {entry[1], entry[2], pending[1][4]}
    end
  end
  return out
`;

/**
 * Parse `maxmemory` / `maxmemory_policy` out of an `INFO memory` reply and
 * return the policy when the server can evict keys under memory pressure.
 */
function evictingMaxmemoryPolicy(info: string): string | undefined {
  const field = (name: string) => info.match(new RegExp(`^${name}:(.*)$`, 'm'))?.[1]?.trim();
  const policy = field('maxmemory_policy');
  if (!policy || policy === 'noeviction' || Number(field('maxmemory') ?? 0) <= 0) return undefined;
  return policy;
}

/**
 * Flatten an error into searchable text. node-redis MULTI failures throw a
 * `MultiErrorReply` whose own message is just "N commands failed…" — the real
 * per-command errors (e.g. BUSYGROUP) live in `err.replies`, so those are
 * folded in too.
 */
function errorText(err: unknown): string {
  const parts: string[] = [err instanceof Error ? err.message : String(err)];
  if (err instanceof Error && 'replies' in err && Array.isArray((err as { replies?: unknown[] }).replies)) {
    parts.push(...(err as { replies: unknown[] }).replies.map(r => String(r)));
  }
  return parts.join('; ');
}

/** Order two stream ids (`<ms>-<seq>`). */
function compareStreamIds(a: string, b: string): number {
  const [aMs = '0', aSeq = '0'] = a.split('-');
  const [bMs = '0', bSeq = '0'] = b.split('-');
  const ms = BigInt(aMs) - BigInt(bMs);
  if (ms !== 0n) return ms < 0n ? -1 : 1;
  const seq = BigInt(aSeq) - BigInt(bSeq);
  return seq === 0n ? 0 : seq < 0n ? -1 : 1;
}

/**
 * Mastra PubSub backed by Valkey Streams.
 *
 * - Each topic maps to a Valkey stream key `<prefix>:<topic>`.
 * - Subscriptions with `options.group` use a real Valkey consumer group, so
 *   competing subscribers in the same group share the work (round-robin).
 * - Subscriptions without a group get fan-out semantics (every subscriber sees
 *   every event). All fan-out subscribers to one topic in this instance share
 *   one private consumer group and one reader connection; each extra callback
 *   is dispatched locally, so it costs no Valkey connection.
 * - Nack triggers redelivery by re-publishing the event with an incremented
 *   `deliveryAttempt` field, then XACK-ing the original. This trades strict
 *   FIFO ordering on retry for a simple, reliable redelivery path.
 */
export interface ValkeyStreamsPubSubConfig {
  url?: string;
  keyPrefix?: string;
  blockMs?: number;
  valkeyOptions?: ValkeyClientOptions;
  /**
   * Approximate maximum number of entries kept per stream. On every publish we
   * issue MAXLEN ~ N which lets Valkey trim opportunistically. Defaults to
   * 10_000 — set to 0 to disable trimming.
   */
  maxStreamLength?: number;
  /**
   * Idle expiry (in ms): a sliding TTL refreshed on every write to the stream
   * (publish, nack retry, group re-creation). Each write resets it, so an
   * actively-used stream never expires mid-flight; a stream left idle for the
   * full duration is deleted by Valkey automatically.
   *
   * This is a BACKSTOP, not the primary cleanup. Normal cleanup is explicit:
   * `clearTopic` deletes a topic's stream the moment its lifecycle ends. This
   * option only bounds memory for streams that never reach a `clearTopic` call
   * — e.g. a run that crashed before cleanup — so they don't linger forever.
   *
   * Defaults to 7 days (604_800_000). Set to 0 to disable expiry.
   *
   * Applies to every topic except those carrying a single agent run's or
   * thread's events (`agent.stream.*`, `agent.control.*`,
   * `agent.thread-stream.*`), which take the shorter retention their cached
   * replay log uses — a day for run topics, matching the lifetime of the
   * record that authorizes reading them, and an hour for thread streams.
   * This value still caps those, so lowering it lowers them too, and `0`
   * disables expiry for every topic.
   */
  streamIdleTtlMs?: number;
  /**
   * How often (in ms) each subscription runs a reclaim pass (XPENDING + XCLAIM) to recover messages
   * that an earlier consumer in the group read but never acked. Defaults to
   * 30_000 ms. Set to 0 to disable.
   */
  reclaimIntervalMs?: number;
  /**
   * Minimum idle time (in ms) before a pending message is eligible for
   * reclaim. Should be much larger than typical in-flight processing time to
   * avoid double-delivery. The orchestration worker's heartbeat resets an
   * event's idle time every `leaseRenewIntervalMs` (10 seconds by default);
   * keep this above that interval, or an evented workflow step that's still
   * running can be delivered again. Defaults to 60_000 ms.
   */
  reclaimIdleMs?: number;
  /**
   * Maximum number of times a single event will be redelivered via nack
   * before it is dropped (acked without republish). Defaults to 5. Set to
   * `Infinity` to disable the cap (events redeliver forever on every nack).
   *
   * `0` is treated as `Infinity` with a one-time warn for back-compat;
   * prefer `Infinity` to disable the cap explicitly.
   */
  maxDeliveryAttempts?: number;
  /**
   * Base delay (in ms) before a nacked event is redelivered. The delay
   * doubles with each delivery attempt (base, 2×base, 4×base, …) up to 30
   * seconds, so a handler failing on a brief outage of something it depends
   * on does not spend its `maxDeliveryAttempts` budget within milliseconds.
   * Defaults to 1000. `0` redelivers immediately.
   *
   * Does not apply to `uncappedEventTypes`, which retry from 50ms up to 1s.
   * `unsubscribe()` and `close()` cut a pending delay short and redeliver
   * right away.
   */
  redeliveryDelayMs?: number;
  /**
   * How long (in ms) a handler may hold a message in-flight (neither acked nor
   * nacked) before the reclaim loop gives up on it and nacks it on the
   * handler's behalf. The nack republishes the event with an incremented
   * `deliveryAttempt`, so `maxDeliveryAttempts` still bounds retries, and acks
   * the original entry; the hung handler's own eventual ack/nack becomes a
   * no-op.
   *
   * Without this, an in-flight entry is only ever recovered by a *different*
   * consumer in the group once it has been idle for `reclaimIdleMs`. A
   * single-consumer group therefore holds a hung message until the process
   * restarts. Defaults to 0 (disabled). When set, it should be comfortably
   * larger than the slowest legitimate handler.
   */
  inFlightTimeoutMs?: number;
  /**
   * Optional logger for diagnostics. When omitted, suppressed errors
   * (BUSYGROUP, malformed payloads, connection-close races) are swallowed
   * silently. When provided, those paths emit `debug`/`warn` entries so
   * operators can see what's happening without noise on the happy path.
   */
  logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
}

export class ValkeyStreamsPubSub extends PubSub implements LeaseProvider {
  // Valkey Streams is a pull transport: consumers issue XREADGROUP to read
  // events. Mastra reads this to know an OrchestrationWorker is required.
  override get supportedModes(): ReadonlyArray<PubSubDeliveryMode> {
    return ['pull'];
  }

  override get supportsOffsets(): boolean {
    return false;
  }

  /**
   * True while the reclaim loop runs (`reclaimIntervalMs > 0`): a message a dead
   * consumer held goes to a sibling once it has been idle for `reclaimIdleMs`.
   */
  override get redeliversUnacked(): boolean {
    return this.#reclaimIntervalMs > 0;
  }

  /**
   * The configured `maxDeliveryAttempts` (default 5, `Infinity` when the cap
   * is disabled). Evented workflows fail a run on this delivery.
   */
  override get maxDeliveryAttempts(): number {
    return this.#maxDeliveryAttempts;
  }

  protected override onUnsupportedOffset(offset: number): void {
    this.#logger?.warn?.(`valkey-streams: numeric replay offset ${offset} is unsupported; falling back to full replay`);
  }

  #writeClient: ValkeyClientType;
  #connectOptions: ValkeyClientOptions;
  #keyPrefix: string;
  #blockMs: number;
  #maxStreamLength: number;
  #streamIdleTtlMs: number;
  #reclaimIntervalMs: number;
  #reclaimIdleMs: number;
  #maxDeliveryAttempts: number;
  #inFlightTimeoutMs: number;
  #redeliveryDelayMs: number;
  #logger?: ValkeyStreamsPubSubConfig['logger'];
  // Keyed by `${topic}::${cbId}` so the same callback can be subscribed to
  // multiple topics independently. Without the topic in the key,
  // unsubscribe(otherTopic, cb) would tear down the wrong subscription.
  // Fan-out subscribers to one topic share a reader, so several keys can point
  // at the same Subscription record.
  #subscriptions: Map<string, Subscription> = new Map();
  // Per topic, the teardowns this instance has started. `clearTopic` waits on
  // these before deleting the stream so a reader still draining does not watch
  // its group vanish (NOGROUP) and its own XGROUP DESTROY does not race the DEL.
  #teardowns: Map<string, Set<Promise<void>>> = new Map();
  // The shared fan-out reader per topic, and readers still being opened (so
  // concurrent first subscribers to a topic open only one).
  #fanoutReaders: Map<string, Subscription> = new Map();
  #pendingFanoutReaders: Map<string, Promise<Subscription>> = new Map();
  #cbIds: WeakMap<EventCallback, string> = new WeakMap();
  #pendingPublishes: Set<Promise<unknown>> = new Set();
  // Stream nacks waiting out their redelivery backoff. close() wakes them and
  // waits for their republish before releasing the writer.
  #pendingRedeliveries: Set<Promise<void>> = new Set();
  // `localOnly` publishes bypass Valkey entirely so values carrying live
  // methods (e.g. `MastraModelOutput` returned from an evented agent run via
  // `workflows-finish`) survive intact. Mirrors the same contract honored by
  // `UnixSocketPubSub` so consumers like `Mastra.__registerInternalWorkflow`
  // get consistent semantics across transports.
  #localCallbacks: Map<string, Map<EventCallback, { uncappedEventTypes?: readonly string[]; ready?: Promise<void> }>> =
    new Map();
  #closed = false;
  #writerReleased = false;
  #evictionPolicyChecked = false;

  constructor(options: ValkeyStreamsPubSubConfig = {}) {
    super();
    const url = options.url ?? options.valkeyOptions?.url ?? 'valkey://localhost:6379';
    this.#connectOptions = { ...options.valkeyOptions, url };
    this.#writeClient = createClient(this.#connectOptions) as ValkeyClientType;
    this.#logger = options.logger;
    this.#attachErrorLogger(this.#writeClient, 'write');
    this.#keyPrefix = options.keyPrefix ?? 'mastra:topic';
    this.#blockMs = options.blockMs ?? 1000;
    this.#maxStreamLength = options.maxStreamLength ?? 10_000;
    const ttl = options.streamIdleTtlMs ?? DEFAULT_STREAM_IDLE_TTL_MS;
    // Must be a non-negative integer: node-redis serializes the PEXPIRE arg with
    // toString(), and Valkey rejects a non-integer/Infinity ('value is not an
    // integer or out of range'). Without this guard a bad value would poison
    // every publish MULTI and be silently swallowed on the nack/recovery
    // paths, so fail fast at construction instead.
    if (!Number.isInteger(ttl) || ttl < 0) {
      throw new Error(`valkey-streams: streamIdleTtlMs must be a non-negative integer (milliseconds), got ${ttl}`);
    }
    this.#streamIdleTtlMs = ttl;
    this.#reclaimIntervalMs = options.reclaimIntervalMs ?? 30_000;
    this.#reclaimIdleMs = options.reclaimIdleMs ?? 60_000;
    const cap = options.maxDeliveryAttempts ?? 5;
    if (cap === 0) {
      options.logger?.warn?.(
        'valkey-streams: maxDeliveryAttempts=0 is treated as Infinity for back-compat; pass Infinity to disable the cap explicitly.',
      );
      this.#maxDeliveryAttempts = Infinity;
    } else if (cap < 0 || Number.isNaN(cap)) {
      throw new Error(`valkey-streams: maxDeliveryAttempts must be >= 1 or Infinity, got ${cap}`);
    } else {
      this.#maxDeliveryAttempts = cap;
    }
    const inFlightTimeout = options.inFlightTimeoutMs ?? 0;
    if (!Number.isFinite(inFlightTimeout) || inFlightTimeout < 0) {
      throw new Error(
        `valkey-streams: inFlightTimeoutMs must be a non-negative number (milliseconds), got ${inFlightTimeout}`,
      );
    }
    this.#inFlightTimeoutMs = inFlightTimeout;
    const redeliveryDelay = options.redeliveryDelayMs ?? 1_000;
    if (!Number.isFinite(redeliveryDelay) || redeliveryDelay < 0) {
      throw new Error(
        `valkey-streams: redeliveryDelayMs must be a non-negative number (milliseconds), got ${redeliveryDelay}`,
      );
    }
    this.#redeliveryDelayMs = redeliveryDelay;
  }

  /**
   * Attach the `'error'` listener node-redis requires on every client. Without
   * one, a mid-life socket close makes the client emit an unhandled `'error'`,
   * which (per EventEmitter semantics) throws from inside ValkeySocket's error
   * handler BEFORE the built-in reconnect is scheduled — the process gets an
   * uncaughtException and the client is left permanently un-reconnected
   * (isOpen=true, isReady=false), hanging every subsequent command. Merely
   * having a listener lets node-redis's own reconnect run.
   *
   * Logged at warn so operators can see connection churn, throttled to one line
   * per 30s per client: node-redis re-emits `'error'` roughly every 500ms while
   * a server is unreachable, and with one reader client per fan-out topic and
   * per grouped subscription an outage would otherwise flood the logs with
   * thousands of identical lines.
   */
  #attachErrorLogger(client: ValkeyClientType, role: 'write' | 'read', extra: Record<string, unknown> = {}): void {
    let lastWarnAt = 0;
    client.on('error', err => {
      const now = Date.now();
      if (now - lastWarnAt < 30_000) return;
      lastWarnAt = now;
      this.#logger?.warn?.(`valkey-streams: ${role} client connection error (node-redis will reconnect)`, {
        ...extra,
        err: err instanceof Error ? err.message : err,
      });
    });
  }

  #subKey(topic: string, cb: EventCallback): string {
    let cbId = this.#cbIds.get(cb);
    if (!cbId) {
      cbId = globalThis.crypto.randomUUID();
      this.#cbIds.set(cb, cbId);
    }
    return `${topic}::${cbId}`;
  }

  /** Lazily connect the shared writer client. Idempotent. */
  async #ensureWriterConnected(): Promise<void> {
    if (this.#writeClient.isOpen) return;
    await this.#writeClient.connect();
    if (!this.#evictionPolicyChecked) {
      this.#evictionPolicyChecked = true;
      void this.#warnOnEvictingPolicy();
    }
  }

  /**
   * Consumer-group state, lease keys and TTL'd streams are all live data. A
   * server with `maxmemory` set and any policy other than `noeviction` deletes
   * them under memory pressure (silently losing events and leases), so warn
   * once. INFO rather than CONFIG GET because managed services often block CONFIG.
   */
  async #warnOnEvictingPolicy(): Promise<void> {
    try {
      const policy = evictingMaxmemoryPolicy(String(await this.#writeClient.command(['INFO', 'memory'])));
      if (!policy) return;
      const warn = this.#logger?.warn ? this.#logger.warn.bind(this.#logger) : console.warn;
      warn(
        `valkey-streams: maxmemory-policy is "${policy}". Under memory pressure the server will evict ` +
          `pubsub keys (TTL'd streams, consumer groups, lease keys), losing events and leases. ` +
          `Set maxmemory-policy to "noeviction".`,
      );
    } catch (err) {
      this.#logger?.debug?.('valkey-streams: maxmemory-policy check failed', { err: errorText(err) });
    }
  }

  #streamKey(topic: string): string {
    return `${this.#keyPrefix}:${topic}`;
  }

  /**
   * The idle TTL to stamp on `topic`'s stream, in milliseconds (`0` = none).
   *
   * `streamIdleTtlMs` is sized for the topics that need it: work queues whose
   * grouped consumers must still find their backlog after an outage. A topic
   * belonging to one agent run or thread has no such consumer, so it takes the
   * shorter retention its cached replay log already uses — otherwise a
   * finished run's stream sits in Valkey for the full backstop.
   *
   * A configured `streamIdleTtlMs` still caps every topic, so lowering it
   * lowers these too, and `0` disables expiry everywhere as documented.
   */
  #idleTtlFor(topic: string): number {
    if (this.#streamIdleTtlMs === 0) return 0;
    const scoped = streamTopicIdleTtlMs(topic);
    return scoped === undefined ? this.#streamIdleTtlMs : Math.min(scoped, this.#streamIdleTtlMs);
  }

  async publish(
    topic: string,
    event: Omit<Event, 'id' | 'createdAt'>,
    options?: { localOnly?: boolean },
  ): Promise<void> {
    if (this.#closed) throw new Error('ValkeyStreamsPubSub: cannot publish on closed client');

    // `localOnly` events stay entirely within the publishing process. They are
    // never serialized through Valkey, so live values on the payload (e.g.
    // `MastraModelOutput` returned via `workflows-finish` for an evented
    // agent run) keep their prototype and methods intact.
    if (options?.localOnly) {
      const localEvent: Event = {
        ...event,
        id: globalThis.crypto.randomUUID(),
        createdAt: new Date(),
        deliveryAttempt: event.deliveryAttempt ?? 1,
      };
      this.#deliverLocal(topic, localEvent);
      return;
    }

    // Track the whole remote publish, connect included, so close() can drain
    // a publish that is still connecting and not only one already in XADD.
    const promise = this.#publishRemote(topic, event);
    this.#pendingPublishes.add(promise);
    try {
      await promise;
    } finally {
      this.#pendingPublishes.delete(promise);
    }
  }

  async #publishRemote(topic: string, event: Omit<Event, 'id' | 'createdAt'>): Promise<void> {
    await this.#ensureWriterConnected();

    const id = globalThis.crypto.randomUUID();
    const createdAt = new Date();
    const payload: Event = {
      ...event,
      id,
      createdAt,
      deliveryAttempt: event.deliveryAttempt ?? 1,
    };
    const xaddOptions = this.#xaddTrimOptions();
    const streamKey = this.#streamKey(topic);
    const idleTtlMs = this.#idleTtlFor(topic);
    // When a TTL is configured the write and its PEXPIRE run in one MULTI
    // transaction. A detached PEXPIRE could fail or be skipped (process exit)
    // after a successful XADD — and on the *last* write before a topic is
    // abandoned there is no "next write" to self-heal, leaving an immortal
    // stream despite the TTL. Atomicity closes that window.
    const promise =
      idleTtlMs > 0
        ? this.#writeClient
            .multi()
            .xAdd(streamKey, '*', { event: JSON.stringify(payload) }, xaddOptions)
            .pExpire(streamKey, idleTtlMs)
            .exec()
            .then(replies => {
              // XADD in the same transaction guarantees the key exists, so
              // PEXPIRE must reply 1; anything else means the TTL backstop is
              // not actually armed for this stream.
              if (Number(replies[1]) !== 1) {
                this.#logger?.warn?.('valkey-streams: PEXPIRE inside publish MULTI did not apply', {
                  streamKey,
                  reply: String(replies[1]),
                });
              }
            })
        : this.#writeClient.xAdd(streamKey, '*', { event: JSON.stringify(payload) }, xaddOptions);
    await promise;
  }

  #xaddTrimOptions(): { TRIM?: { strategy: 'MAXLEN'; strategyModifier: '~'; threshold: number } } {
    if (this.#maxStreamLength <= 0) return {};
    return { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: this.#maxStreamLength } };
  }

  async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
    if (this.#closed) throw new Error('ValkeyStreamsPubSub: cannot subscribe on closed client');
    const cap = options?.maxDeliveryAttempts;
    if (cap !== undefined && !(cap >= 1)) {
      throw new Error(`valkey-streams: subscribe maxDeliveryAttempts must be >= 1 or Infinity, got ${cap}`);
    }
    const key = this.#subKey(topic, cb);
    if (this.#subscriptions.has(key)) return; // idempotent: same (topic, cb) already subscribed

    // Register for `localOnly` delivery before wiring up the Valkey reader so a
    // racing publisher in the same process never misses this subscriber.
    let localBucket = this.#localCallbacks.get(topic);
    if (!localBucket) {
      localBucket = new Map();
      this.#localCallbacks.set(topic, localBucket);
    }
    const pending = localBucket.get(cb);
    if (pending) return pending.ready;
    const registration = {
      uncappedEventTypes: options?.uncappedEventTypes,
      ready: undefined as Promise<void> | undefined,
    };
    localBucket.set(cb, registration);
    try {
      registration.ready = this.#subscribeReader(topic, cb, key, options);
      await registration.ready;
    } catch (error) {
      if (localBucket.get(cb) === registration) {
        localBucket.delete(cb);
        if (localBucket.size === 0) this.#localCallbacks.delete(topic);
      }
      throw error;
    }
  }

  async #subscribeReader(topic: string, cb: EventCallback, key: string, options?: SubscribeOptions) {
    await this.#ensureWriterConnected();

    const groupAnchor = options?.startFrom === 'latest' ? '$' : '0';
    if (options?.group) {
      const sub = await this.#openSubscription(topic, cb, options.group, groupAnchor);
      sub.uncappedEventTypes = options.uncappedEventTypes;
      sub.maxDeliveryAttempts = options.maxDeliveryAttempts;
      this.#subscriptions.set(key, sub);
      sub.loop = this.#runReadLoop(sub);
      this.#startReclaimLoop(sub);
      return;
    }

    // Fan-out: every subscriber to this topic in this instance shares one
    // consumer group and reader. Join the topic's reader if one is open (or
    // being opened); otherwise open it.
    for (;;) {
      const reader = this.#fanoutReaders.get(topic);
      if (reader) return this.#joinFanoutReader(reader, cb, key, groupAnchor);
      const opening = this.#pendingFanoutReaders.get(topic);
      if (!opening) break;
      await opening.catch(() => {});
    }
    const opening = this.#openSubscription(topic, cb, undefined, groupAnchor);
    this.#pendingFanoutReaders.set(topic, opening);
    try {
      const sub = await opening;
      // Register in the same tick the pending entry is cleared, so a
      // subscriber waiting on `opening` finds the reader and joins it.
      this.#fanoutReaders.set(topic, sub);
      this.#subscriptions.set(key, sub);
      sub.loop = this.#runReadLoop(sub);
      this.#startReclaimLoop(sub);
    } finally {
      this.#pendingFanoutReaders.delete(topic);
    }
  }

  /**
   * Add a callback to a topic's open fan-out reader. The reader may already
   * have delivered entries this subscriber should see (`startFrom: 'earliest'`)
   * or still be catching up on entries it should not (`startFrom: 'latest'`),
   * so the new member buffers live entries while its starting point is
   * resolved, replays what it missed, then switches to live delivery.
   */
  async #joinFanoutReader(sub: Subscription, cb: EventCallback, key: string, anchor: '0' | '$'): Promise<void> {
    if (sub.members.has(cb)) {
      // A concurrent subscribe for this (topic, cb) already joined.
      this.#subscriptions.set(key, sub);
      return;
    }
    const member: FanoutMember = { joining: [] };
    sub.members.set(cb, member);
    this.#subscriptions.set(key, sub);
    const active = () => sub.members.get(cb) === member && !sub.stopped;

    try {
      if (anchor === '$') {
        // Skip everything already in the stream, even entries the shared
        // reader has not reached yet.
        const [tail] = await this.#writeClient.xRevRange(sub.streamKey, '+', '-', { COUNT: 1 });
        member.skipThrough = tail?.id;
      } else {
        // Entries up to the group's last-delivered id were read before this
        // member was buffering, so replay them; later ones arrive live.
        let boundary: string | undefined;
        try {
          const groups = await this.#writeClient.xInfoGroups(sub.streamKey);
          const info = groups.find(g => String(g.name) === sub.group);
          boundary = info ? String(info['last-delivered-id']) : undefined;
        } catch (err) {
          // No stream (or group) means nothing has been delivered yet.
          if (!errorText(err).match(/no such key|NOGROUP/i)) throw err;
        }
        if (boundary && boundary !== '0-0') {
          member.skipThrough = boundary;
          let start = '-';
          while (active()) {
            const page = await this.#writeClient.xRange(sub.streamKey, start, boundary, { COUNT: REPLAY_PAGE_SIZE });
            for (const entry of page) {
              if (!active()) break;
              this.#deliverDetached(sub, cb, entry.message);
            }
            if (page.length < REPLAY_PAGE_SIZE) break;
            start = `(${page[page.length - 1]!.id}`;
          }
        }
      }
    } catch (err) {
      sub.members.delete(cb);
      this.#subscriptions.delete(key);
      throw err;
    }

    if (!active()) return;
    const buffered = member.joining ?? [];
    for (const entry of buffered) {
      if (member.skipThrough && compareStreamIds(entry.id, member.skipThrough) <= 0) continue;
      this.#deliverDetached(sub, cb, entry.fields);
    }
    // `skipThrough` stays set: the reader may still be dispatching a batch read
    // before this member joined (already replayed), or lagging behind a
    // `latest` member's starting point. clearTopic resets it.
    member.joining = undefined;
  }

  async #openSubscription(
    topic: string,
    cb: EventCallback,
    groupName: string | undefined,
    groupAnchor: '0' | '$',
  ): Promise<Subscription> {
    const isGrouped = groupName !== undefined;
    const group = groupName ?? `__fanout-${globalThis.crypto.randomUUID()}`;
    const consumer = `${group}-${globalThis.crypto.randomUUID()}`;
    const streamKey = this.#streamKey(topic);

    // Create the consumer group if it doesn't exist. MKSTREAM creates the
    // stream if needed. BUSYGROUP means another subscriber raced us — fine.
    //
    // Brand-new groups default to '0' (stream start) so a worker which
    // subscribes after a publish still sees the backlog. Callers can opt into
    // '$' with startFrom: 'latest' when they only want future events. Existing
    // groups (BUSYGROUP path) always keep their checkpoint. Stream growth is
    // bounded by the MAXLEN ~ trim applied on every publish.
    const idleTtlMs = this.#idleTtlFor(topic);
    try {
      if (idleTtlMs > 0) {
        // MKSTREAM may create an empty stream key, so the TTL must be stamped
        // in the same MULTI — otherwise a topic that is subscribed to but
        // never published to (e.g. a per-run control topic) has no expiry and
        // lingers in Valkey forever. When the group already exists (a sibling
        // won the race), exec() throws a MultiErrorReply whose message does
        // NOT contain "BUSYGROUP" — it lives in err.replies — while the
        // PEXPIRE in the same transaction still applies, so the TTL is
        // refreshed even on that path.
        await this.#writeClient
          .multi()
          .xGroupCreate(streamKey, group, groupAnchor, { MKSTREAM: true })
          .pExpire(streamKey, idleTtlMs)
          .exec();
      } else {
        await this.#writeClient.xGroupCreate(streamKey, group, groupAnchor, { MKSTREAM: true });
      }
    } catch (err) {
      const msg = errorText(err);
      if (!msg.includes('BUSYGROUP')) throw err;
      this.#logger?.debug?.('valkey-streams: consumer group already exists', { topic, group });
    }

    // Each reader (per fan-out topic, per grouped subscription) gets a
    // dedicated connection because XREADGROUP with BLOCK > 0 holds the
    // connection until a message arrives.
    const readClient = createClient(this.#connectOptions) as ValkeyClientType;
    this.#attachErrorLogger(readClient, 'read', { topic });
    await readClient.connect();
    const readerClientId = await this.#readerClientId(readClient);

    return {
      members: new Map([[cb, {}]]),
      settling: new Map(),
      backoffs: new Set(),
      topic,
      streamKey,
      group,
      consumer,
      isGrouped,
      groupAnchor,
      lastId: undefined,
      readClient,
      readerClientId,
      stopped: false,
      loop: undefined,
      reclaimTimer: undefined,
      inFlight: new Map(),
    };
  }

  /**
   * Best-effort server-side connection id for a dedicated reader, used to
   * interrupt its blocking XREADGROUP on teardown (CLIENT UNBLOCK). An older
   * server or a restricted ACL can deny the command; that must not prevent
   * subscribing, so a failure leaves the id undefined and `#stopSubscription`
   * falls back to closing the reader.
   */
  async #readerClientId(readClient: ValkeyClientType): Promise<number | undefined> {
    try {
      const id = Number(await readClient.command(['CLIENT', 'ID']));
      return Number.isInteger(id) ? id : undefined;
    } catch (err) {
      this.#logger?.debug?.('valkey-streams: CLIENT ID failed', { err: errorText(err) });
      return undefined;
    }
  }

  /**
   * Periodically reclaim idle pending entries in this subscription's group so
   * that messages a crashed/stuck consumer read but never acked get redelivered
   * to a live sibling. Fan-out groups are private to one consumer, so there is
   * no sibling to claim from and the XPENDING/XCLAIM scan is skipped for them;
   * the loop still runs so `inFlightTimeoutMs` can recover a hung handler,
   * which is the only recovery path a single-consumer group has.
   */
  #startReclaimLoop(sub: Subscription): void {
    if (this.#reclaimIntervalMs <= 0) return;
    if (!sub.isGrouped && this.#inFlightTimeoutMs <= 0) return;

    const tick = async () => {
      if (sub.stopped || this.#closed) return;
      try {
        await this.#expireInFlight(sub);
        if (!sub.isGrouped) {
          sub.reclaimTimer = setTimeout(runTick, this.#reclaimIntervalMs);
          return;
        }
        // List idle pending entries first and only claim the ones this
        // subscription is not already processing. Claiming (XAUTOCLAIM/XCLAIM)
        // resets the entry's idle clock even when the claimant already owns it,
        // so a claim-then-skip design would let a handler running longer than
        // reclaimIdleMs re-invoke itself (pre-fix) or keep refreshing the idle
        // timer on every tick and starve a live sibling of a genuinely stalled
        // entry. Filtering before the claim leaves in-flight entries untouched:
        // if the handler settles, ack/nack removes them from the PEL; if it is
        // truly hung, the idle clock keeps running and a sibling claims them.
        //
        // The scan is paginated: locally in-flight entries stay in the PEL
        // (by design, above) and are listed on every tick, so with a single
        // fixed-size page they could fill it and hide a reclaimable entry
        // that sorts after them. Walk pages with an exclusive start id until
        // the page comes back short or the claim batch is full.
        const ids: string[] = [];
        let afterId: string | undefined;
        for (;;) {
          const page = await this.#writeClient.xPendingRange(sub.streamKey, sub.group, RECLAIM_PAGE_SIZE, {
            IDLE: this.#reclaimIdleMs,
            afterId,
          });
          for (const p of page) {
            if (sub.inFlight.has(p.id)) continue;
            ids.push(p.id);
            if (ids.length >= RECLAIM_PAGE_SIZE) break;
          }
          if (page.length < RECLAIM_PAGE_SIZE || ids.length >= RECLAIM_PAGE_SIZE) break;
          afterId = page[page.length - 1]!.id;
        }
        // Stop may have started while XPENDING was in flight; claiming now would
        // move entries onto a consumer that is about to go away.
        if (ids.length === 0 || sub.stopped || this.#closed) {
          if (sub.stopped || this.#closed) return;
          sub.reclaimTimer = setTimeout(runTick, this.#reclaimIntervalMs);
          return;
        }
        // The claim script re-checks min-idle atomically, so if a sibling claimed
        // an entry between the XPENDING and here it is simply omitted from the reply.
        const claimed = (await this.#writeClient.command([
          'EVAL',
          CLAIM_WITH_DELIVERIES_SCRIPT,
          '1',
          sub.streamKey,
          sub.group,
          sub.consumer,
          String(this.#reclaimIdleMs),
          ...ids,
        ])) as Array<[string, string[], number]>;
        for (const [id, flatFields, deliveries] of claimed) {
          const fields: Record<string, string> = {};
          for (let i = 0; i + 1 < flatFields.length; i += 2) fields[flatFields[i]!] = flatFields[i + 1]!;
          // A successful claim already transferred ownership; drain its full batch
          // even if stop started meanwhile, otherwise the entries sit pending under
          // this consumer until a sibling's idle window elapses again.
          await this.#deliverMessage(sub, id, fields, Number(deliveries) - 1);
        }
      } catch (err) {
        this.#logger?.debug?.('valkey-streams: reclaim failed', {
          topic: sub.topic,
          group: sub.group,
          err: err instanceof Error ? err.message : err,
        });
      }
      if (sub.stopped || this.#closed) return;
      sub.reclaimTimer = setTimeout(runTick, this.#reclaimIntervalMs);
    };

    const runTick = () => {
      sub.reclaimLoop = tick().finally(() => {
        sub.reclaimLoop = undefined;
      });
    };
    sub.reclaimTimer = setTimeout(runTick, this.#reclaimIntervalMs);
  }

  /**
   * Give up on local in-flight entries older than `inFlightTimeoutMs` by
   * nacking them on the handler's behalf. This is the only way a
   * single-consumer group recovers a hung handler: the reclaim loop never
   * claims its own in-flight entries (see the tick above), so without a
   * timeout the entry stays pending until the process restarts.
   */
  async #expireInFlight(sub: Subscription): Promise<void> {
    if (this.#inFlightTimeoutMs <= 0) return;
    const cutoff = Date.now() - this.#inFlightTimeoutMs;
    for (const [streamId, entry] of sub.inFlight) {
      if (entry.since > cutoff) continue;
      this.#logger?.warn?.('valkey-streams: handler exceeded inFlightTimeoutMs; nacking on its behalf', {
        topic: sub.topic,
        group: sub.group,
        streamId,
        inFlightMs: Date.now() - entry.since,
      });
      // The local marker is not proof of ownership: once the entry has been
      // idle >= reclaimIdleMs a sibling may have claimed it, or it may have
      // been acked outright. `expire` verifies ownership and settles in one
      // atomic step, honours maxDeliveryAttempts, and removes the entry
      // from `inFlight` either way.
      await entry.expire();
    }
  }

  async unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    const localBucket = this.#localCallbacks.get(topic);
    if (localBucket) {
      localBucket.delete(cb);
      if (localBucket.size === 0) this.#localCallbacks.delete(topic);
    }

    const key = this.#subKey(topic, cb);
    const sub = this.#subscriptions.get(key);
    if (!sub) return;
    this.#subscriptions.delete(key);
    if (sub.teardown) return sub.teardown;

    if (sub.members.size > 1 && sub.members.delete(cb)) {
      // Other members keep the reader. Entries handed to this member no
      // longer wait on it.
      for (const settle of [...sub.settling.values()]) void settle(cb);
      return;
    }

    // Last member: close the reader. The member stays attached so entries an
    // already-issued read returns are still delivered to it. A subscriber
    // arriving from now on opens a fresh reader rather than join this one.
    if (this.#fanoutReaders.get(topic) === sub) this.#fanoutReaders.delete(topic);
    sub.stopped = true;
    // Nacks waiting out a redelivery backoff republish now rather than hold
    // up shutdown; close() waits for those republishes before the writer goes.
    for (const wake of [...sub.backoffs]) wake();
    if (sub.reclaimTimer) {
      clearTimeout(sub.reclaimTimer);
      sub.reclaimTimer = undefined;
    }
    sub.teardown = this.#stopSubscription(sub);
    this.#trackTeardown(topic, sub.teardown);
    return sub.teardown;
  }

  async #stopSubscription(sub: Subscription): Promise<void> {
    // Interrupt the in-flight blocking XREADGROUP on the server side, then let
    // the loop settle before closing its connection. Closing first (the
    // previous order) returns before the server releases the blocked read, which
    // can then observe the group vanish below and log NOGROUP
    // (mastra-ai/mastra#31465). Never issue commands on the blocked reader itself.
    const unblocked = await this.#unblockReader(sub);

    // No-hang fallback: an unbounded read (blockMs: 0) never returns on its own,
    // and a missing/denied CLIENT ID or an UNBLOCK that reported "not blocked"
    // (0) leaves nothing to interrupt it, so close the reader to break the block.
    // With a finite blockMs the read returns on its own, so it is left to settle
    // in the await below rather than risk closing it out from under delivery.
    let readerClosed = false;
    if (!unblocked && this.#blockMs === 0) {
      await this.#quitReader(sub);
      readerClosed = true;
    }

    if (sub.loop) {
      try {
        await sub.loop;
      } catch (err) {
        // loop exits naturally when the read is interrupted; surface only at debug.
        this.#logger?.debug?.('valkey-streams: read loop exited with error', {
          topic: sub.topic,
          err: errorText(err),
        });
      }
    }

    // Clearing the timer prevents future claims, but an issued claim still owns work.
    await sub.reclaimLoop;

    // Close the reader (the fallback above may already have) before destroying
    // its private group, so no read is pending against a group we are deleting.
    if (!readerClosed) await this.#quitReader(sub);

    // For fan-out, drop the private group entirely so the stream can be reclaimed.
    if (!sub.isGrouped) {
      try {
        await this.#writeClient.xGroupDestroy(sub.streamKey, sub.group);
      } catch (err) {
        this.#logger?.debug?.('valkey-streams: xGroupDestroy failed', {
          topic: sub.topic,
          group: sub.group,
          err: errorText(err),
        });
      }
    }
  }

  /**
   * Interrupt the reader's blocking XREADGROUP without touching its connection,
   * so its read loop settles before the socket closes or its group is dropped.
   * Best-effort: a missing id (CLIENT ID denied/unsupported) or a denied
   * UNBLOCK returns false and the caller falls back to closing the reader.
   */
  async #unblockReader(sub: Subscription): Promise<boolean> {
    if (sub.readerClientId === undefined) return false;
    try {
      await this.#ensureWriterConnected();
      const result = await this.#writeClient.command(['CLIENT', 'UNBLOCK', String(sub.readerClientId)]);
      // 1 = a blocked command was aborted, 0 = the connection was not blocked.
      return Number(result) > 0;
    } catch (err) {
      this.#logger?.debug?.('valkey-streams: CLIENT UNBLOCK failed', { topic: sub.topic, err: errorText(err) });
      return false;
    }
  }

  async #quitReader(sub: Subscription): Promise<void> {
    try {
      await sub.readClient.quit();
    } catch (err) {
      this.#logger?.debug?.('valkey-streams: reader quit failed', {
        topic: sub.topic,
        err: errorText(err),
      });
    }
  }

  /**
   * Track a subscription teardown so a concurrent `clearTopic(topic)` can wait
   * for it before deleting the stream. Local to this instance (cross-process
   * lifecycle ownership stays with the caller). Entries remove themselves when
   * the teardown settles; `#stopSubscription` swallows its own errors, so a
   * rejection is not expected but is handled the same as settlement.
   */
  #trackTeardown(topic: string, teardown: Promise<void>): void {
    const existing = this.#teardowns.get(topic);
    const set = existing ?? new Set<Promise<void>>();
    if (!existing) this.#teardowns.set(topic, set);
    set.add(teardown);
    const forget = () => {
      set.delete(teardown);
      if (set.size === 0 && this.#teardowns.get(topic) === set) this.#teardowns.delete(topic);
    };
    void teardown.then(forget, forget);
  }

  /**
   * Await this instance's in-flight teardowns for `topic`. Snapshot then await,
   * looping in case another unsubscribe for the topic starts while waiting, so
   * `clearTopic`'s DEL never races a reader that is still draining its group.
   * Error-tolerant: a failed teardown must not block the delete.
   */
  async #awaitTopicTeardowns(topic: string): Promise<void> {
    for (;;) {
      const pending = [...(this.#teardowns.get(topic) ?? [])];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async flush(): Promise<void> {
    // Wait for any in-flight publishes to settle.
    if (this.#pendingPublishes.size > 0) {
      await Promise.allSettled([...this.#pendingPublishes]);
    }
  }

  /**
   * Delete a topic's stream, and with it every consumer group on that stream.
   * This is the Valkey implementation of the optional `clearTopic` hook that
   * consumers (e.g. `DurableAgent`) call to free a topic once its lifecycle is
   * over — without it, a persistent backend accumulates every finished run's
   * stream until Valkey exhausts its memory.
   *
   * Because it removes events for ALL consumers and destroys their groups, only
   * call it once nothing will read the topic again. A subscriber still attached
   * when the stream is deleted recovers on its own (the read loop recreates the
   * group on NOGROUP) but will have missed the deleted entries.
   *
   * Best-effort and non-throwing: callers commonly invoke this fire-and-forget
   * (`void clearTopic(...)`), so a rejection would surface as an
   * unhandledRejection. Failures are swallowed and logged; the `streamIdleTtlMs`
   * backstop (when configured) reclaims anything a failed delete leaves behind.
   */
  async clearTopic(topic: string): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#ensureWriterConnected();
      // Let this instance's own in-flight teardowns for the topic finish first.
      // A reader still draining would otherwise observe NOGROUP once DEL
      // removes its group, and its own XGROUP DESTROY would race the DEL.
      await this.#awaitTopicTeardowns(topic);
      await this.#writeClient.del(this.#streamKey(topic));
      // Valkey stream IDs can restart below the last delivered ID after DEL.
      // Attached subscribers therefore recover this known-new stream from its
      // beginning instead of anchoring past newly published entries.
      for (const sub of this.#subscriptions.values()) {
        if (sub.topic === topic) {
          sub.lastId = undefined;
          sub.groupAnchor = '0';
          for (const member of sub.members.values()) member.skipThrough = undefined;
        }
      }
    } catch (err) {
      // warn, not debug: a failed delete means the memory leak clearTopic
      // exists to prevent is silently recurring for this topic.
      this.#logger?.warn?.('valkey-streams: clearTopic failed', {
        topic,
        err: err instanceof Error ? err.message : err,
      });
    }
  }

  override async trimTopic(
    topic: string,
    {
      runId,
      producedBefore,
      retainTerminalEvents,
    }: { runId: string; producedBefore?: number; retainTerminalEvents?: boolean },
  ): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#ensureWriterConnected();
      const streamKey = this.#streamKey(topic);
      const [tail] = await this.#writeClient.xRevRange(streamKey, '+', '-', { COUNT: 1 });
      if (!tail) return;
      let start = '-';
      for (;;) {
        const page = await this.#writeClient.xRange(streamKey, start, tail.id, { COUNT: REPLAY_PAGE_SIZE });
        const ids: string[] = [];
        for (const entry of page) {
          try {
            const event = JSON.parse(entry.message.event ?? '{}') as {
              runId?: string;
              data?: { type?: string; status?: string; producedAt?: unknown; pinned?: unknown };
            };
            if (event.runId !== runId) continue;
            if (
              retainTerminalEvents &&
              event.data?.status !== 'suspended' &&
              ['run-registered', 'run-completed', 'run-failed', 'run-aborted'].includes(event.data?.type ?? '')
            )
              continue;
            if (producedBefore !== undefined) {
              const producedAt = event.data?.producedAt;
              if (typeof producedAt !== 'number' || producedAt > producedBefore || event.data?.pinned) continue;
            }
            ids.push(entry.id);
          } catch {
            // Unparseable entries cannot be attributed to this run.
          }
        }
        if (ids.length > 0) await this.#writeClient.command(['XDEL', streamKey, ...ids]);
        if (page.length < REPLAY_PAGE_SIZE) break;
        start = `(${page[page.length - 1]!.id}`;
      }
    } catch (err) {
      this.#logger?.warn?.('valkey-streams: trimTopic failed', {
        topic,
        err: err instanceof Error ? err.message : err,
      });
    }
  }

  /**
   * Lease key used in Valkey. Distinct prefix from streams so leases and
   * streams can't collide on key namespace.
   */
  #leaseKey(key: string): string {
    return `${this.#keyPrefix}:lease:${key}`;
  }

  /**
   * Atomic claim via SET NX PX. Idempotent for the same owner: if the
   * current value is already this owner, we refresh the TTL instead of
   * failing. Cross-process callers race here; Valkey serializes them.
   */
  async acquireLease(key: string, owner: string, ttlMs: number): Promise<{ acquired: boolean; owner?: string }> {
    if (this.#closed) return { acquired: false };
    await this.#ensureWriterConnected();
    const redisKey = this.#leaseKey(key);
    const result = await this.#writeClient.set(redisKey, owner, { NX: true, PX: ttlMs });
    if (result === 'OK') return { acquired: true, owner };
    // Someone holds the key. Re-claim only if we still own it, refreshing the
    // TTL atomically: a bare GET+PEXPIRE would let us extend a *new* owner's
    // lease if the key expired and was re-acquired between the two calls.
    const script = `
      local current = redis.call("GET", KEYS[1])
      if current == ARGV[1] then
        redis.call("PEXPIRE", KEYS[1], ARGV[2])
        return 1
      end
      return 0
    `;
    const refreshed = await this.#writeClient.eval(script, {
      keys: [redisKey],
      arguments: [owner, String(ttlMs)],
    });
    if (refreshed === 1) return { acquired: true, owner };
    return { acquired: false, owner: (await this.#writeClient.get(redisKey)) ?? undefined };
  }

  async getLeaseOwner(key: string): Promise<string | undefined> {
    if (this.#closed) return undefined;
    await this.#ensureWriterConnected();
    const current = await this.#writeClient.get(this.#leaseKey(key));
    return current ?? undefined;
  }

  /**
   * Release only if we still own it. Implemented as GET+DEL with a Lua
   * script so the check-and-delete is atomic against concurrent renewals
   * from other processes.
   */
  async releaseLease(key: string, owner: string): Promise<void> {
    // Not `#closed`: a run that releases its agent thread lease and nacks during
    // close() still republishes through the writer, so the release has to reach
    // Valkey too, or the process that gets the redelivery finds the lease held.
    if (this.#writerReleased) return;
    await this.#ensureWriterConnected();
    const script = `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      else
        return 0
      end
    `;
    await this.#writeClient.eval(script, {
      keys: [this.#leaseKey(key)],
      arguments: [owner],
    });
  }

  /**
   * Extend the TTL only if we still own the lease. Returns false if the
   * lease was lost (expired or another owner took it).
   */
  async renewLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
    if (this.#closed) return false;
    await this.#ensureWriterConnected();
    const script = `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("PEXPIRE", KEYS[1], ARGV[2])
      else
        return 0
      end
    `;
    const result = await this.#writeClient.eval(script, {
      keys: [this.#leaseKey(key)],
      arguments: [owner, String(ttlMs)],
    });
    return result === 1;
  }

  /**
   * Atomically hand the lease from `fromOwner` to `toOwner`, refreshing the
   * TTL to the full `ttlMs`, without the key ever going empty.
   *
   * Implemented as a single Lua script (GET == fromOwner -> SET toOwner PX)
   * so a racing process cannot win the key between a release and a re-acquire.
   * Returns false if `fromOwner` no longer holds the lease (expired or taken),
   * in which case the caller should fall back to a fresh `acquireLease`.
   */
  async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number): Promise<boolean> {
    if (this.#closed) return false;
    await this.#ensureWriterConnected();
    const script = `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])
        return 1
      else
        return 0
      end
    `;
    const result = await this.#writeClient.eval(script, {
      keys: [this.#leaseKey(key)],
      arguments: [fromOwner, toOwner, String(ttlMs)],
    });
    return result === 1;
  }

  /**
   * Disconnect all clients and stop all subscription loops.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    // Walk the actual subscriptions and pass the original topic through so
    // unsubscribe's key lookup works. A shared fan-out reader is torn down by
    // unsubscribing each of its members.
    const subs = new Set(this.#subscriptions.values());
    await Promise.all([...subs].flatMap(sub => [...sub.members.keys()].map(cb => this.unsubscribe(sub.topic, cb))));
    if (this.#pendingRedeliveries.size > 0) {
      await Promise.allSettled([...this.#pendingRedeliveries]);
    }
    this.#localCallbacks.clear();

    // Let publishes that were accepted before close() reach the stream. A
    // workflow's terminal event is often the last thing written before
    // shutdown; quitting the writer under it would drop the event and reject
    // the caller with a ClosingError.
    await this.flush();

    this.#writerReleased = true;
    if (this.#writeClient.isOpen) {
      try {
        await this.#writeClient.quit();
      } catch (err) {
        this.#logger?.debug?.('valkey-streams: writer quit failed', {
          err: err instanceof Error ? err.message : err,
        });
      }
    }
  }

  async #runReadLoop(sub: Subscription): Promise<void> {
    while (!sub.stopped) {
      let result;
      try {
        result = await sub.readClient.xReadGroup(sub.group, sub.consumer, [{ key: sub.streamKey, id: '>' }], {
          COUNT: 10,
          BLOCK: this.#blockMs,
        });
      } catch (err) {
        if (sub.stopped) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('NOGROUP')) {
          // The stream or its consumer group was deleted out from under us
          // (clearTopic, a streamIdleTtlMs expiry, or an external FLUSH). XREADGROUP
          // returns NOGROUP immediately, ignoring BLOCK, so without recovery
          // this loop busy-retries forever and the subscriber goes permanently
          // deaf — a later publish recreates the stream but not the group.
          // Recreate the group after the last delivered stream entry so events
          // published during recovery remain visible. Before the first delivery,
          // preserve the subscription's original earliest/latest anchor.
          const recoveryAnchor = sub.lastId ?? sub.groupAnchor;
          const recoveryTtlMs = this.#idleTtlFor(sub.topic);
          try {
            if (recoveryTtlMs > 0) {
              // MKSTREAM recreates an (empty) stream key, so the TTL must be
              // stamped in the same MULTI — a detached PEXPIRE that fails or is
              // skipped would leave an abandoned-but-recreated topic lingering
              // forever with no further write to self-heal it. Note that when
              // the group already exists (a sibling won the race), exec()
              // throws a MultiErrorReply whose message does NOT contain
              // "BUSYGROUP" — it lives in err.replies — while the PEXPIRE in
              // the same transaction still applies, so the TTL is refreshed
              // even on that path.
              await this.#writeClient
                .multi()
                .xGroupCreate(sub.streamKey, sub.group, recoveryAnchor, { MKSTREAM: true })
                .pExpire(sub.streamKey, recoveryTtlMs)
                .exec();
            } else {
              await this.#writeClient.xGroupCreate(sub.streamKey, sub.group, recoveryAnchor, { MKSTREAM: true });
            }
            this.#logger?.debug?.('valkey-streams: recreated consumer group after NOGROUP', {
              topic: sub.topic,
              group: sub.group,
            });
          } catch (recreateErr) {
            const rmsg = errorText(recreateErr);
            if (!rmsg.includes('BUSYGROUP')) {
              this.#logger?.debug?.('valkey-streams: consumer group re-create failed', { topic: sub.topic, err: rmsg });
            }
          }
        } else {
          this.#logger?.debug?.('valkey-streams: xReadGroup failed', {
            topic: sub.topic,
            group: sub.group,
            err: msg,
          });
        }
        // Pause briefly then retry (with the group recreated, if it was NOGROUP).
        await new Promise(r => setTimeout(r, 100));
        continue;
      }

      if (!result || result.length === 0) continue;

      for (const stream of result) {
        for (const entry of stream.messages) {
          // Entries returned by an issued read belong to us even after stop.
          // Leaving them pending would hand them to a sibling's reclaim, which
          // counts as a delivery the handler never saw.
          sub.lastId = entry.id;
          await this.#deliverMessage(sub, entry.id, entry.message);
        }
      }
    }
  }

  /**
   * Hands one stream entry to the subscription's handler.
   *
   * `priorDeliveries` is how many times the group already delivered this
   * entry. The reclaim loop passes it for an entry it took over from another
   * consumer; a first read passes nothing. It is added to the payload's
   * `deliveryAttempt`, so the handler sees how many times this message has
   * really been handed out: a nack republishes the message as a new entry
   * carrying `deliveryAttempt + 1`, so the payload counts the deliveries of
   * earlier entries and Valkey's counter counts this one's. Without the Valkey
   * part, a consumer that dies mid-handler (it never nacks) leaves the next
   * consumer the same attempt number, and a message that kills every consumer
   * it reaches never runs out of attempts.
   */
  async #deliverMessage(
    sub: Subscription,
    streamId: string,
    fields: Record<string, string>,
    priorDeliveries = 0,
  ): Promise<void> {
    const event = this.#parseEvent(fields);
    if (!event) {
      this.#logger?.debug?.('valkey-streams: malformed payload, dropping', {
        topic: sub.topic,
        streamId,
      });
      try {
        await this.#writeClient.xAck(sub.streamKey, sub.group, streamId);
      } catch (ackErr) {
        this.#logger?.debug?.('valkey-streams: xAck after malformed payload failed', {
          topic: sub.topic,
          err: ackErr instanceof Error ? ackErr.message : ackErr,
        });
      }
      return;
    }
    if (priorDeliveries > 0) event.deliveryAttempt = (event.deliveryAttempt ?? 1) + priorDeliveries;

    let settled = false;
    const ack = async () => {
      if (settled) return;
      settled = true;
      try {
        // Only ack against this consumer group. Do NOT xDel: the stream may
        // be consumed by other groups, and xDel removes the entry for all of
        // them. Stream growth is bounded elsewhere via MAXLEN-style trimming.
        await this.#writeClient.xAck(sub.streamKey, sub.group, streamId);
      } catch (err) {
        this.#logger?.debug?.('valkey-streams: ack cleanup failed', {
          topic: sub.topic,
          err: err instanceof Error ? err.message : err,
        });
      } finally {
        // Clear the in-flight guard only AFTER the entry has been settled.
        // Clearing before the xAck resolves would open a window where the
        // entry is neither in-flight nor acked, so a reclaim tick landing in
        // that window (the entry is already idle >= reclaimIdleMs for a
        // long-running handler) would redeliver and re-invoke the handler.
        sub.inFlight.delete(streamId);
      }
    };
    const nack = async () => {
      if (settled) return;
      settled = true;
      const attempt = event.deliveryAttempt ?? 1;
      // Cap redelivery to avoid an infinite poison-pill loop. When the cap
      // is hit we drop the event (xAck without republish) and warn so an
      // operator can find it in logs.
      const max = sub.maxDeliveryAttempts ?? this.#maxDeliveryAttempts;
      if (attempt >= max && !sub.uncappedEventTypes?.includes(event.type)) {
        this.#logger?.warn?.('valkey-streams: dropping event after max delivery attempts', {
          topic: sub.topic,
          eventType: event.type,
          eventId: event.id,
          attempt,
          max,
        });
        try {
          // Group-scoped ack only — see ack() above for why we never xDel.
          await this.#writeClient.xAck(sub.streamKey, sub.group, streamId);
        } catch (err) {
          this.#logger?.debug?.('valkey-streams: ack on dropped poison message failed', {
            topic: sub.topic,
            err: err instanceof Error ? err.message : err,
          });
        } finally {
          // Cleared only after settlement — see ack() for the reclaim-window
          // rationale.
          sub.inFlight.delete(streamId);
        }
        return;
      }
      // Back off before redelivering so a handler failing on a brief outage
      // of something it depends on does not burn its delivery budget in a
      // few milliseconds. unsubscribe()/close() wake the wait early.
      const delay = this.#redeliveryDelay(attempt, !!sub.uncappedEventTypes?.includes(event.type));
      if (delay > 0 && !sub.stopped) {
        const backoff = new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer);
            sub.backoffs.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, delay);
          sub.backoffs.add(wake);
        });
        const redelivery = backoff.then(() => republish());
        this.#pendingRedeliveries.add(redelivery);
        try {
          await redelivery;
        } finally {
          this.#pendingRedeliveries.delete(redelivery);
        }
        return;
      }
      await republish();
    };
    const republish = async () => {
      const attempt = event.deliveryAttempt ?? 1;
      // One script republishes with the incremented deliveryAttempt, refreshes
      // the TTL and acks the original, and only while this consumer still owns
      // it: during the backoff a sibling may have reclaimed (and acked) the
      // entry, and a late republish would then re-run work it already did and
      // xAck its entry out from under it. If the script fails, the original
      // stays pending so the reclaim loop (or another consumer) picks it up.
      const next: Event = {
        ...event,
        deliveryAttempt: attempt + 1,
      };
      let owned: unknown;
      try {
        owned = await this.#writeClient.eval(NACK_IF_OWNED_SCRIPT, {
          keys: [sub.streamKey],
          arguments: [
            sub.group,
            sub.consumer,
            streamId,
            JSON.stringify(next),
            String(this.#idleTtlFor(sub.topic)),
            String(this.#maxStreamLength > 0 ? this.#maxStreamLength : 0),
          ],
        });
      } catch (err) {
        this.#logger?.warn?.('valkey-streams: nack republish failed; leaving original pending for reclaim', {
          topic: sub.topic,
          eventId: event.id,
          err: err instanceof Error ? err.message : err,
        });
        // Allow this entry to be redelivered: reset settled so the next
        // delivery attempt (via reclaim) can ack/nack it again. The entry
        // is intentionally left pending, so clear the in-flight guard now to
        // make it eligible for a future reclaim.
        settled = false;
        sub.inFlight.delete(streamId);
        return;
      }
      // Cleared only after settlement — see ack() for the reclaim-window
      // rationale.
      sub.inFlight.delete(streamId);
      if (owned !== 1) {
        this.#logger?.debug?.('valkey-streams: nacked entry no longer owned (reclaimed or already settled); ignored', {
          topic: sub.topic,
          group: sub.group,
          streamId,
        });
      }
    };

    // Timeout-driven nack, used by #expireInFlight. Like `nack` above this
    // can run while a sibling may have reclaimed the entry, so the ownership
    // check and the republish+xAck must be one atomic server-side step: a
    // read-then-nack would let a sibling XCLAIM land in between, and we'd
    // republish a duplicate and xAck the sibling's entry out from under it.
    // Either way the local marker is settled afterwards so a late ack/nack
    // from the hung handler is a no-op.
    const expire = async () => {
      if (settled) return;
      settled = true;
      sub.settling.delete(streamId);
      const attempt = event.deliveryAttempt ?? 1;
      const max = sub.maxDeliveryAttempts ?? this.#maxDeliveryAttempts;
      const drop = attempt >= max && !sub.uncappedEventTypes?.includes(event.type);
      const payload = drop ? '' : JSON.stringify({ ...event, deliveryAttempt: attempt + 1 } satisfies Event);
      let owned: unknown;
      try {
        owned = await this.#writeClient.eval(NACK_IF_OWNED_SCRIPT, {
          keys: [sub.streamKey],
          arguments: [
            sub.group,
            sub.consumer,
            streamId,
            payload,
            String(this.#idleTtlFor(sub.topic)),
            String(this.#maxStreamLength > 0 ? this.#maxStreamLength : 0),
          ],
        });
      } catch (err) {
        this.#logger?.warn?.('valkey-streams: timeout nack failed; leaving original pending for reclaim', {
          topic: sub.topic,
          eventId: event.id,
          err: err instanceof Error ? err.message : err,
        });
        // Same recovery as a failed nack republish: the entry is still
        // pending, so let a future reclaim (or the next timeout pass, if the
        // handler is still hung) retry it. Fan-out readers have no reclaim
        // scan, so they keep the timeout registration for the next pass.
        settled = false;
        sub.settling.set(streamId, cb => settleMember(cb, false));
        if (sub.isGrouped) sub.inFlight.delete(streamId);
        else sub.inFlight.set(streamId, { since: Date.now(), expire });
        return;
      }
      sub.inFlight.delete(streamId);
      if (owned !== 1) {
        this.#logger?.warn?.(
          'valkey-streams: handler exceeded inFlightTimeoutMs but entry is no longer owned; disowning',
          { topic: sub.topic, group: sub.group, streamId },
        );
        return;
      }
      if (drop) {
        this.#logger?.warn?.('valkey-streams: dropping event after max delivery attempts', {
          topic: sub.topic,
          eventType: event.type,
          eventId: event.id,
          attempt,
          max,
        });
      }
    };

    // Mark this entry in-flight for the reclaim loop's benefit for exactly the
    // window between invoking the handler and the delivery settling (ack/nack).
    // Heartbeat for long handlers: reset the entry's PEL idle time so the
    // reclaim loop (ours or a sibling's) does not XCLAIM it mid-execution, and
    // push back the local inFlightTimeoutMs deadline.
    const extend = async () => {
      const entry = sub.inFlight.get(streamId);
      // Once this consumer starts settling, a renew can race its own ack and
      // see the entry gone; that is not a loss to another consumer.
      if (settled || !entry || entry.expire !== expire) return;
      entry.since = Date.now();
      if (sub.isGrouped) {
        // 0: a sibling reclaimed the entry, so this handler no longer owns it.
        const owned = await this.#writeClient.eval(EXTEND_IF_OWNED_SCRIPT, {
          keys: [sub.streamKey],
          arguments: [sub.group, sub.consumer, streamId],
        });
        return owned !== 0;
      }
      return true;
    };

    // The entry is settled in Valkey once, after every member it was handed to
    // has settled: acked if all acked, nacked (one republish) if any nacked.
    // Members joining the topic buffer the entry instead; members whose
    // starting point is past it skip it.
    const waiting = new Set<EventCallback>();
    let anyNack = false;
    const settleMember = async (cb: EventCallback, nacked: boolean) => {
      if (settled || !waiting.delete(cb)) return;
      if (nacked) anyNack = true;
      if (waiting.size > 0) return;
      sub.settling.delete(streamId);
      await (anyNack ? nack() : ack());
    };
    const targets: EventCallback[] = [];
    for (const [cb, member] of sub.members) {
      if (member.joining) {
        member.joining.push({ id: streamId, fields });
        continue;
      }
      if (member.skipThrough) {
        if (compareStreamIds(streamId, member.skipThrough) <= 0) continue;
        member.skipThrough = undefined;
      }
      waiting.add(cb);
      targets.push(cb);
    }
    if (targets.length === 0) {
      await ack();
      return;
    }

    sub.inFlight.set(streamId, { since: Date.now(), expire });
    sub.settling.set(streamId, cb => settleMember(cb, false));
    for (const cb of targets) {
      // Each member gets its own Event object so one handler mutating it
      // can't affect another.
      const memberEvent = targets.length === 1 ? event : this.#parseEvent(fields)!;
      this.#invokeCallback(
        cb,
        memberEvent,
        () => settleMember(cb, false),
        () => settleMember(cb, true),
        extend,
      );
    }
  }

  /**
   * Invoke a handler without awaiting it. EventCallback is typed `=> void`
   * but handlers commonly return a promise (TS allows Promise<void> to satisfy
   * void); a rejection or synchronous throw routes to nack instead of silently
   * dropping the message. We do NOT await — serializing messages on a
   * subscription would deadlock orchestration callbacks that await their own
   * future events.
   */
  #invokeCallback(
    cb: EventCallback,
    event: Event,
    ack: () => Promise<void>,
    nack: () => Promise<void>,
    extend?: () => Promise<boolean | void>,
  ): void {
    try {
      const result: unknown = cb(event, ack, nack, extend);
      if (result && typeof (result as { then?: unknown; catch?: unknown }).catch === 'function') {
        (result as Promise<unknown>).catch(async () => {
          await nack();
        });
      }
    } catch {
      void nack();
    }
  }

  #parseEvent(fields: Record<string, string>): Event | undefined {
    try {
      const event = JSON.parse(fields.event ?? '{}') as Event;
      // createdAt is serialized as a string; rehydrate.
      if (typeof event.createdAt === 'string') {
        event.createdAt = new Date(event.createdAt);
      }
      return event;
    } catch {
      return undefined;
    }
  }

  /**
   * Deliver an entry to one fan-out member outside the shared group's PEL:
   * entries the topic's reader handed out before the member joined. Ack is a
   * no-op (the group settles the entry on its own); nack republishes, which
   * redelivers to every member just as a nack on the shared entry would.
   */
  #deliverDetached(sub: Subscription, cb: EventCallback, fields: Record<string, string>): void {
    const event = this.#parseEvent(fields);
    if (!event) return;
    let settled = false;
    const nack = async () => {
      if (settled) return;
      settled = true;
      const attempt = event.deliveryAttempt ?? 1;
      if (attempt >= this.#maxDeliveryAttempts) {
        this.#logger?.warn?.('valkey-streams: dropping event after max delivery attempts', {
          topic: sub.topic,
          eventType: event.type,
          eventId: event.id,
          attempt,
          max: this.#maxDeliveryAttempts,
        });
        return;
      }
      const payload = { event: JSON.stringify({ ...event, deliveryAttempt: attempt + 1 } satisfies Event) };
      const replayTtlMs = this.#idleTtlFor(sub.topic);
      try {
        if (replayTtlMs > 0) {
          await this.#writeClient
            .multi()
            .xAdd(sub.streamKey, '*', payload, this.#xaddTrimOptions())
            .pExpire(sub.streamKey, replayTtlMs)
            .exec();
        } else {
          await this.#writeClient.xAdd(sub.streamKey, '*', payload, this.#xaddTrimOptions());
        }
      } catch (err) {
        this.#logger?.warn?.('valkey-streams: nack republish failed for replayed event', {
          topic: sub.topic,
          eventId: event.id,
          err: err instanceof Error ? err.message : err,
        });
      }
    };
    this.#invokeCallback(
      cb,
      event,
      async () => {
        settled = true;
      },
      nack,
    );
  }

  /**
   * How long to wait before redelivering a nacked event. Uncapped events
   * (workflow terminal events) retry quickly with jitter; the rest back off
   * exponentially from `redeliveryDelayMs` up to 30 seconds.
   */
  #redeliveryDelay(attempt: number, uncapped: boolean): number {
    if (uncapped) return Math.min(1_000, 50 * 2 ** Math.min(attempt - 1, 5)) * (0.75 + Math.random() * 0.25);
    if (this.#redeliveryDelayMs === 0) return 0;
    return Math.min(this.#redeliveryDelayMs * 2 ** (attempt - 1), 30_000);
  }

  #deliverLocal(topic: string, event: Event): void {
    const callbacks = this.#localCallbacks.get(topic);
    if (!callbacks || callbacks.size === 0) return;
    for (const cb of callbacks.keys()) {
      this.#invokeLocalCallback(topic, event, cb);
    }
  }

  #invokeLocalCallback(topic: string, event: Event, cb: EventCallback): void {
    const registration = this.#localCallbacks.get(topic)?.get(cb);
    let settled = false;
    const ack = async () => {
      settled = true;
    };
    const nack = async () => {
      if (settled) return;
      settled = true;
      if (!registration?.uncappedEventTypes?.includes(event.type)) return;
      const attempt = event.deliveryAttempt ?? 1;
      const delay = Math.min(1_000, 50 * 2 ** Math.min(attempt - 1, 5));
      setTimeout(
        () => {
          if (!this.#closed && this.#localCallbacks.get(topic)?.get(cb) === registration) {
            this.#invokeLocalCallback(topic, { ...event, deliveryAttempt: attempt + 1 }, cb);
          }
        },
        delay * (0.75 + Math.random() * 0.25),
      );
    };
    try {
      const result: unknown = (cb as (event: Event, ack: () => Promise<void>, nack: () => Promise<void>) => unknown)(
        event,
        ack,
        nack,
      );
      if (result && typeof (result as { then?: unknown; catch?: unknown }).catch === 'function') {
        (result as Promise<unknown>).catch(err => {
          this.#logger?.debug?.('valkey-streams: local subscriber rejected', {
            topic,
            err: err instanceof Error ? err.message : err,
          });
        });
      }
    } catch (err) {
      this.#logger?.debug?.('valkey-streams: local subscriber threw', {
        topic,
        err: err instanceof Error ? err.message : err,
      });
    }
  }
}

interface FanoutMember {
  // Set while the member is resolving its starting point; live entries are
  // buffered here and delivered once it has caught up.
  joining?: { id: string; fields: Record<string, string> }[];
  // Entries with ids up to this one were already delivered to (or precede the
  // starting point of) this member.
  skipThrough?: string;
}

/**
 * A reader: one consumer, one connection. A grouped subscription has exactly
 * one member; a fan-out reader is shared by every fan-out subscriber to its
 * topic in this instance.
 */
interface Subscription {
  uncappedEventTypes?: readonly string[];
  // Overrides the transport's maxDeliveryAttempts for this subscription.
  maxDeliveryAttempts?: number;
  members: Map<EventCallback, FanoutMember>;
  // Per in-flight entry: marks a member settled-with-ack when it leaves early.
  settling: Map<string, (cb: EventCallback) => Promise<void>>;
  // Wakers for nacks waiting out their redelivery backoff.
  backoffs: Set<() => void>;
  topic: string;
  streamKey: string;
  group: string;
  consumer: string;
  isGrouped: boolean;
  groupAnchor: '0' | '$';
  lastId: string | undefined;
  readClient: ValkeyClientType;
  // Server-side connection id of `readClient` (CLIENT ID), when the server
  // reports one. Used to CLIENT UNBLOCK its blocking XREADGROUP on teardown.
  readerClientId?: number;
  stopped: boolean;
  loop: Promise<void> | undefined;
  reclaimTimer: ReturnType<typeof setTimeout> | undefined;
  reclaimLoop?: Promise<void>;
  teardown?: Promise<void>;
  // Stream entry IDs currently being processed locally by this subscription.
  // The reclaim loop consults this to avoid re-invoking the handler for a
  // message whose original delivery is still in flight (self-redelivery).
  // `expire` is the timeout path's atomic nack-if-still-owned.
  inFlight: Map<string, { since: number; expire: () => Promise<void> }>;
}
