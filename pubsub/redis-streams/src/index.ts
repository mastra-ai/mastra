import { PubSub, streamTopicIdleTtlMs } from '@mastra/core/events';
import type { Event, EventCallback, LeaseProvider, PubSubDeliveryMode, SubscribeOptions } from '@mastra/core/events';
import {
  ClientOfflineError,
  ConnectionTimeoutError,
  createClient,
  createCluster,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
  TimeoutError,
} from 'redis';
import type {
  RedisClientOptions,
  RedisClientType,
  RedisClusterOptions,
  RedisClusterType,
  RedisFunctions,
  RedisModules,
  RedisScripts,
  RespVersions,
} from 'redis';

/** Page size for the reclaim loop's XPENDING scan and the max entries claimed per tick. */
const RECLAIM_PAGE_SIZE = 100;
const DEFAULT_STREAM_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TRIM_PAGE_SIZE = 500;
// Literal rather than imported so the package works with every @mastra/core
// in its peer range.
const DEFAULT_DELETE_ACKNOWLEDGED_TOPICS = ['workflows', 'workflows-finish'];
// A restarted Redis answers `-LOADING` until it has replayed its RDB/AOF, which
// takes from seconds to minutes, and a dropped connection fails the commands in
// flight on it. node-redis retries neither, so a publish that fails there loses
// the event (e.g. a finished step's step.end, whose step then runs again).
const PUBLISH_RETRY_BUDGET_MS = 120_000;
const PUBLISH_RETRY_DELAY_MS = 250;
/** The longest delay a Node timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;
const TRANSIENT_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED']);

const TRANSIENT_FAILOVER_REPLY =
  /^(MOVED|ASK|READONLY|TRYAGAIN|CLUSTERDOWN|MASTERDOWN)\b|^ERR server closed connection\b/;

function isLoadingError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('LOADING');
}

/**
 * Whether a publish failed for a reason that a later attempt can get past: the
 * server is still loading, or the connection dropped. Other server replies
 * (wrong type, OOM, auth) are not retried.
 */
function isTransientPublishError(error: unknown): boolean {
  if (isLoadingError(error)) return true;
  // Replies seen while a cluster or proxy fails over: the write can land once
  // the new primary takes over.
  if (error instanceof Error && TRANSIENT_FAILOVER_REPLY.test(error.message)) return true;
  if (
    error instanceof SocketClosedUnexpectedlyError ||
    error instanceof ClientOfflineError ||
    error instanceof ConnectionTimeoutError ||
    error instanceof SocketTimeoutError ||
    // The command timed out while it was still queued (its command timeout,
    // which node-redis 6 sets by default on an injected `client`, or a
    // maintenance timeout), so it was never sent.
    error instanceof TimeoutError
  ) {
    return true;
  }
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_SOCKET_CODES.has(code);
}

// The `redis` option types default to RESP3 only; these accept either protocol version.
type ClientOptions = RedisClientOptions<RedisModules, RedisFunctions, RedisScripts, RespVersions>;
type ClusterOptions = RedisClusterOptions<RedisModules, RedisFunctions, RedisScripts, RespVersions>;

/**
 * node-redis 6 rejects a command that is still queued after 5 seconds, for
 * example while the client reconnects. A lease renewal that rejects that way
 * twice makes a durable agent execution stop (`EXECUTION_UNVERIFIED`), and an
 * ack that rejects is dropped. Clients this package creates therefore have no
 * command timeout unless the caller sets one, so queued commands run once the
 * connection is back, as on node-redis 5. An injected `client` keeps its own.
 */
function withoutCommandTimeout<T extends ClientOptions | ClusterOptions>(options: T): T {
  return { ...options, commandOptions: { timeout: undefined, ...options.commandOptions } };
}

type XaddTrimOptions = { TRIM?: { strategy: 'MAXLEN'; strategyModifier: '~'; threshold: number } };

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
 * Lua pattern for the private group a fan-out subscription creates
 * (`__fanout-<uuid>`). A caller's own `group` that only shares the prefix is a
 * named group, and keeps its entries from being trimmed.
 */
const FANOUT_GROUP_LUA_PATTERN = `^__fanout%-${[8, 4, 4, 4, 12].map(n => '%x'.repeat(n)).join('%-')}$`;
/** The same shape, to refuse it as a caller's `group`. */
const FANOUT_GROUP_NAME = /^__fanout-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lua helpers. Stream id parts can exceed 2^53, so they are compared as digit
 * strings (Redis never writes leading zeros): shorter is smaller, else
 * lexicographic.
 *
 * `delete_if_unneeded(key, id)` deletes entry `id` unless a consumer group
 * still needs it, i.e. has not been delivered past it yet or holds it in its
 * pending list. Run right after the settling group's XACK. This is Redis 8.2's
 * `XACKDEL ... ACKED` built from commands Redis 7 and every Valkey have.
 *
 * `oldest_needed(key, named_only)` is the oldest entry a group holds pending or
 * has yet to read, nil when no group counts. With `named_only`, fan-out groups
 * don't count: a crashed process leaves its group behind for good.
 *
 * `append(...)` XADDs an event and refreshes the idle TTL. With `keep_needed`
 * (topics in `deleteAcknowledgedTopics`) the trim never removes an entry a
 * named group still needs: once the stream is over `maxlen`, only entries
 * below the oldest of those go. Returns the stream length when it stays over
 * `maxlen` because of them, else 0.
 */
const STREAM_LUA = `
  local function cmp_part(a, b)
    if #a ~= #b then return #a < #b and -1 or 1 end
    if a == b then return 0 end
    return a < b and -1 or 1
  end
  local function id_before(a, b)
    local a_ms, a_seq = string.match(a, "^(%d+)-(%d+)$")
    local b_ms, b_seq = string.match(b, "^(%d+)-(%d+)$")
    local c = cmp_part(a_ms, b_ms)
    if c == 0 then c = cmp_part(a_seq, b_seq) end
    return c < 0
  end
  local function delete_if_unneeded(key, id)
    if redis.call("EXISTS", key) == 0 then return 0 end
    for _, info in ipairs(redis.call("XINFO", "GROUPS", key)) do
      local name, last
      for i = 1, #info, 2 do
        if info[i] == "name" then name = info[i + 1]
        elseif info[i] == "last-delivered-id" then last = info[i + 1] end
      end
      if id_before(last, id) then return 0 end
      if #redis.call("XPENDING", key, name, id, id, 1) > 0 then return 0 end
    end
    return redis.call("XDEL", key, id)
  end
  local function oldest_needed(key, named_only)
    local oldest
    for _, info in ipairs(redis.call("XINFO", "GROUPS", key)) do
      local name, last
      for i = 1, #info, 2 do
        if info[i] == "name" then name = info[i + 1]
        elseif info[i] == "last-delivered-id" then last = info[i + 1] end
      end
      if not named_only or not string.match(name, "${FANOUT_GROUP_LUA_PATTERN}") then
        local needed = redis.call("XPENDING", key, name)[2]
        if not needed then
          -- The entry after the last one delivered. A sequence too large to add to exactly keeps that entry.
          local ms, seq = string.match(last, "^(%d+)-(%d+)$")
          needed = #seq <= 15 and (ms .. "-" .. string.format("%.0f", tonumber(seq) + 1)) or last
        end
        if not oldest or id_before(needed, oldest) then oldest = needed end
      end
    end
    return oldest
  end
  local function append(key, payload, ttl, maxlen, keep_needed)
    local over = 0
    if tonumber(maxlen) > 0 and not keep_needed then
      redis.call("XADD", key, "MAXLEN", "~", maxlen, "*", "event", payload)
    else
      redis.call("XADD", key, "*", "event", payload)
      -- Only a stream over the cap pays for the scan of its groups.
      if tonumber(maxlen) > 0 and redis.call("XLEN", key) > tonumber(maxlen) then
        local oldest = oldest_needed(key, true)
        if oldest then
          redis.call("XTRIM", key, "MINID", oldest)
          over = redis.call("XLEN", key)
          if over <= tonumber(maxlen) then over = 0 end
        else
          redis.call("XTRIM", key, "MAXLEN", "~", maxlen)
        end
      end
    end
    if tonumber(ttl) > 0 then
      redis.call("PEXPIRE", key, ttl)
    end
    return over
  end
`;

/**
 * Publish to a topic in `deleteAcknowledgedTopics`, trimming as `append` does.
 * KEYS[1] stream, ARGV[1] payload, ARGV[2] idle TTL in ms (0 = none),
 * ARGV[3] MAXLEN (0 = no trim)
 */
const APPEND_SCRIPT = `${STREAM_LUA}
  return append(KEYS[1], ARGV[1], ARGV[2], ARGV[3], true)
`;

/**
 * Destroy a group, then trim the entries only it was keeping: everything
 * below the oldest entry a remaining group holds pending or has yet to read.
 * Other groups acknowledged those while this one still needed them, so no
 * later acknowledgement would delete them. With no group left nothing is
 * trimmed: a group created later may still read from the earliest entry.
 * KEYS[1] stream, ARGV[1] group
 */
const DESTROY_GROUP_AND_TRIM_SCRIPT = `${STREAM_LUA}
  if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
  redis.call("XGROUP", "DESTROY", KEYS[1], ARGV[1])
  local oldest = oldest_needed(KEYS[1], false)
  if not oldest then return 0 end
  return redis.call("XTRIM", KEYS[1], "MINID", oldest)
`;

/**
 * Recreate a group whose stream or group was deleted, and refresh the TTL.
 * A stream that is gone starts over, so every entry it gets is new: read it
 * from the start. The last delivered id would skip an event published within
 * the same millisecond, because the new stream can give it that id again.
 * KEYS[1] stream, ARGV[1] group, ARGV[2] where to continue in a stream that
 * still exists, ARGV[3] idle TTL ms (0 = none). A group a sibling already
 * recreated is left as it is. Returns 1 if the stream was gone, else 0.
 */
const RECREATE_GROUP_SCRIPT = `
  local gone = redis.call("EXISTS", KEYS[1]) == 0
  local created = redis.pcall("XGROUP", "CREATE", KEYS[1], ARGV[1], gone and "0" or ARGV[2], "MKSTREAM")
  if created.err and not string.find(created.err, "BUSYGROUP", 1, true) then return created end
  if tonumber(ARGV[3]) > 0 then redis.call("PEXPIRE", KEYS[1], ARGV[3]) end
  return gone and 1 or 0
`;

/**
 * Settle a pending entry only if the given consumer still holds it: republish
 * the payload (if any), XACK, and on a listed topic delete the entry once no
 * group needs it. A consumer that lost the entry to a sibling's reclaim must
 * not take it away from the sibling, so its late ack or nack does nothing.
 * Returns {1, length} when settled (length as `append` returns it), {0, 0}
 * when the consumer does not hold the entry (acked, claimed by a sibling, or
 * its stream or group is gone).
 *
 * KEYS[1] stream key
 * ARGV[1] group, ARGV[2] consumer, ARGV[3] stream entry id,
 * ARGV[4] republish payload ('' = settle without republish),
 * ARGV[5] stream idle TTL in ms (0 = none),
 * ARGV[6] approximate MAXLEN for the republish (0 = no trim),
 * ARGV[7] "1" on a topic in deleteAcknowledgedTopics
 */
const SETTLE_IF_HELD_SCRIPT = `${STREAM_LUA}
  local pending = redis.pcall("XPENDING", KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
  if pending.err or #pending == 0 or pending[1][2] ~= ARGV[2] then
    return {0, 0}
  end
  local over = 0
  if ARGV[4] ~= "" then
    over = append(KEYS[1], ARGV[4], ARGV[5], ARGV[6], ARGV[7] == "1")
  end
  redis.call("XACK", KEYS[1], ARGV[1], ARGV[3])
  if ARGV[7] == "1" then
    delete_if_unneeded(KEYS[1], ARGV[3])
  end
  return {1, over}
`;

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

/** Order two Redis stream ids (`<ms>-<seq>`). */
function compareStreamIds(a: string, b: string): number {
  const [aMs = '0', aSeq = '0'] = a.split('-');
  const [bMs = '0', bSeq = '0'] = b.split('-');
  const ms = BigInt(aMs) - BigInt(bMs);
  if (ms !== 0n) return ms < 0n ? -1 : 1;
  const seq = BigInt(aSeq) - BigInt(bSeq);
  return seq === 0n ? 0 : seq < 0n ? -1 : 1;
}

/**
 * Connect a client, standalone or cluster, within its `socket.connectTimeout`
 * (node-redis default: 5000 ms; 0 disables the bound).
 *
 * node-redis applies `connectTimeout` only to opening the TCP socket. The
 * handshake that follows (CLIENT SETINFO, HELLO/AUTH, SELECT) has no deadline,
 * and the default reconnectStrategy retries a failed attempt forever. So a
 * server that accepts the socket but never replies (a SIGSTOPped process, or a
 * proxy that stopped forwarding) makes `connect()` hang forever. The same
 * budget therefore bounds the whole connect here. On expiry the client is
 * destroyed, which stops its retry loop and lets a later call connect again.
 *
 * destroy() does not stop a cluster's slot discovery: once the nodes answer it
 * still connects node clients that nothing would close. So when the abandoned
 * connect settles, the client is destroyed again unless it is open. Until then
 * no new connect starts on that client: a second discovery would share the
 * first one's node entries, settle before they connect, and its destroy()
 * would miss them. A call made meanwhile waits for the abandoned connect
 * within its own deadline, then connects.
 */
const abandonedConnects = new WeakMap<object, Promise<void>>();

async function connectWithin(
  client: RedisClientType,
  role: 'write' | 'read',
  isReleased: () => boolean = () => false,
): Promise<void> {
  const cluster = client as unknown as Partial<Pick<RedisClusterType, '_options'>>;
  const socket = cluster._options ? cluster._options.defaults?.socket : client.options?.socket;
  const timeoutMs = socket?.connectTimeout ?? 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connecting: Promise<unknown> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    if (!timeoutMs) return;
    timer = setTimeout(() => {
      if (connecting) {
        const settled = connecting
          .catch(() => {})
          .then(() => {
            if (abandonedConnects.get(client) === settled) abandonedConnects.delete(client);
            if (client.isOpen) return;
            try {
              client.destroy();
            } catch {
              // A standalone client's destroy() throws ClientClosedError once closed.
            }
          });
        abandonedConnects.set(client, settled);
        // close() may already have destroyed this client, and a standalone
        // client's destroy() throws ClientClosedError when called twice.
        if (client.isOpen) client.destroy();
      }
      reject(
        new Error(
          `redis-streams: ${role} client did not connect to Redis within ${timeoutMs}ms (socket.connectTimeout); the server is unreachable or not responding`,
        ),
      );
    }, timeoutMs);
  });
  try {
    const abandoned = abandonedConnects.get(client);
    if (abandoned) {
      await Promise.race([abandoned, timedOut]);
      // close() may have released the client while this call waited.
      if (isReleased()) throw new Error(`redis-streams: ${role} client closed while connecting`);
    }
    connecting = client.connect();
    await Promise.race([connecting, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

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
 * Disconnect a client, standalone or cluster.
 *
 * node-redis `quit()` never settles on a client that is open but waiting to
 * reconnect: it marks the socket closed, which ends the reconnect loop before
 * QUIT is ever written. Such a client has nothing on the wire to drain, and its
 * offline-queued commands could not be sent after `quit()` either, so destroy
 * it instead. A cluster's `quit()` quits every node client, so one
 * reconnecting node is enough to hang it.
 */
async function disconnect(client: RedisClientType): Promise<void> {
  if (isReconnecting(client)) {
    client.destroy();
    return;
  }
  await client.quit();
}

/** Open but waiting to reconnect: a standalone client, or any node client of a cluster. */
function isReconnecting(client: RedisClientType): boolean {
  const reconnecting = (c?: { isOpen: boolean; isReady?: boolean }) => !!c && c.isOpen && c.isReady === false;
  const cluster = client as unknown as Partial<Pick<RedisClusterType, 'masters' | 'replicas'>>;
  const nodes = [...(cluster.masters ?? []), ...(cluster.replicas ?? [])];
  return reconnecting(client) || nodes.some(node => reconnecting(node.client));
}

/**
 * Send a command to the node that owns `streamKey`. A cluster client routes by
 * the first key, so the stream key reaches the node the reader's blocking
 * XREADGROUP is pinned to; a standalone client takes the plain form.
 */
async function sendToStreamNode<T>(
  client: RedisClientType,
  streamKey: string,
  args: string[],
  options?: { abortSignal?: AbortSignal },
): Promise<T> {
  const cluster = client as unknown as Partial<Pick<RedisClusterType, 'masters'>>;
  if (Array.isArray(cluster.masters)) {
    return (client as unknown as RedisClusterType).sendCommand<T>(streamKey, false, args, options);
  }
  return client.sendCommand<T>(args, options);
}

/**
 * Upper bound on a best-effort control command (CLIENT ID, CLIENT UNBLOCK).
 * The abort signal drops the command while it is still queued (for example
 * behind a reconnect), so nothing stale is sent later; the race bounds a
 * command that was written but whose reply never comes.
 */
async function sendBounded<T>(client: RedisClientType, streamKey: string, args: string[], ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sent = sendToStreamNode<T>(client, streamKey, args, { abortSignal: controller.signal });
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${args.slice(0, 2).join(' ')} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([sent, expired]);
  } finally {
    clearTimeout(timer);
    sent.catch(() => {});
  }
}

const CONTROL_COMMAND_TIMEOUT_MS = 250;

/**
 * How long close() waits for an unreachable server while it stops its readers
 * and removes their private groups. Long enough for a client to reconnect
 * after a short outage: its attempts are up to a second apart by then.
 */
const CLOSE_TIMEOUT_MS = 2_500;

/**
 * Mastra PubSub backed by Redis Streams.
 *
 * - Each topic maps to a Redis stream key `<prefix>:<topic>`.
 * - Subscriptions with `options.group` use a real Redis consumer group, so
 *   competing subscribers in the same group share the work (round-robin).
 * - Subscriptions without a group get fan-out semantics (every subscriber sees
 *   every event). All fan-out subscribers to one topic in this instance share
 *   one private consumer group and one reader connection; each extra callback
 *   is dispatched locally, so it costs no Redis connection.
 * - Nack triggers redelivery by re-publishing the event with an incremented
 *   `deliveryAttempt` field, then XACK-ing the original. This trades strict
 *   FIFO ordering on retry for a simple, reliable redelivery path.
 */
export interface RedisStreamsPubSubConfig {
  url?: string;
  keyPrefix?: string;
  blockMs?: number;
  /**
   * Options for the `redis` client this pubsub creates. `commandOptions.timeout`
   * is unset unless you set it here; every other option keeps its `redis`
   * default.
   */
  redisOptions?: ClientOptions;
  /**
   * Connect to a Redis Cluster instead of a standalone server. Options are
   * passed to `createCluster()` from `redis`, with `commandOptions.timeout`
   * unset unless you set it. Mutually exclusive with
   * `url`/`redisOptions`/`client`.
   */
  cluster?: ClusterOptions;
  // `client` is typed so that a client on either protocol version is accepted,
  // whether it is built inline or passed from a variable. No narrower cluster
  // type than `any` for the version does both.
  /**
   * A pre-configured, UNCONNECTED `redis` client (standalone or cluster) to
   * use as the shared writer. Blocking readers are created from it with
   * `client.duplicate()`: one per fan-out topic, shared by every fan-out
   * subscriber to that topic on this instance and closed when the last one
   * unsubscribes, plus one per grouped subscription. The client's options
   * are reused but every connection is distinct. The pubsub owns the client's lifecycle
   * (connects on first use, quits on `close()`), so do not share it with the
   * rest of your app. Mutually exclusive with `url`/`redisOptions`/`cluster`.
   *
   * Must be a node-redis 6 client, on RESP2 or RESP3. It keeps its own
   * options, including node-redis 6's 5 second `commandOptions.timeout`;
   * create it with `commandOptions: { timeout: undefined }` to match the
   * clients this pubsub creates.
   */
  client?: RedisClientType<{}, {}, {}, RespVersions> | RedisClusterType<{}, {}, {}, any>;
  /**
   * Approximate maximum number of entries kept per stream. On every publish we
   * issue MAXLEN ~ N which lets Redis trim opportunistically. Defaults to
   * 10_000 — set to 0 to disable trimming.
   *
   * On the topics in `deleteAcknowledgedTopics` the trim never removes an
   * entry a named consumer group still holds or has not read yet, so such a
   * stream can grow past this value (a warning is logged). Fan-out
   * subscriptions (no `group`) do not keep entries from being trimmed.
   */
  maxStreamLength?: number;
  /**
   * Topics whose entries are deleted as soon as every consumer group on the
   * stream has acknowledged them. An entry stays while any group has not
   * read it yet or still holds it unacknowledged. A consumer group created
   * later, or a subscriber starting from the earliest entry, does not see
   * deleted entries.
   *
   * Defaults to `['workflows', 'workflows-finish']`, the evented workflow
   * engine's queue topics, whose events are large and only read once. Every
   * other topic keeps acknowledged entries (up to `maxStreamLength`) so late
   * subscribers can replay them. Pass `[]` to keep acknowledged entries on
   * every topic.
   */
  deleteAcknowledgedTopics?: readonly string[];
  /**
   * Idle expiry (in ms): a sliding TTL refreshed on every write to the stream
   * (publish, subscribe/group creation, nack retry). Each write resets it, so
   * an actively-used stream never expires mid-flight; a stream left idle for
   * the full duration is deleted by Redis automatically — entries, consumer
   * groups and their pending lists included.
   *
   * Defaults to 7 days (604_800_000). Set to 0 to disable expiry: streams
   * then live until an explicit `clearTopic`, and a stream that never reaches
   * one stays in Redis forever.
   *
   * Applies to every topic except those carrying a single agent run's or
   * thread's events (`agent.stream.*`, `agent.control.*`,
   * `agent.thread-stream.*`), which take the shorter retention their cached
   * replay log uses — a day for run topics, matching the lifetime of the
   * record that authorizes reading them, and an hour for thread streams.
   * This value still caps those, so lowering it lowers them too, and `0`
   * disables expiry for every topic.
   *
   * Why a TTL matters: topics fall into two classes.
   * - *Lifecycle-owned* topics (workflow/agent run streams, request/reply
   *   topics) are cleaned up eagerly via `clearTopic` when their lifecycle
   *   ends. For these the TTL is a backstop covering crashes and missed
   *   cleanup.
   * - *Open-ended* topics (per-conversation streams, per-project feeds) have
   *   no moment at which any process can safely declare them finished, so
   *   nothing ever calls `clearTopic` on them. For these the TTL is the ONLY
   *   reclamation mechanism; with it disabled they accumulate for the
   *   lifetime of the Redis instance.
   *
   * Sizing: the TTL must exceed the longest window in which an idle stream is
   * still legitimately useful — chiefly, how long a grouped worker may be down
   * and still expect to replay its backlog on restart. If workers can be
   * offline longer than the TTL while publishers stay quiet, raise it.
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
   * Maximum number of deliveries of a single event. A nack on the last one
   * drops the event (acks it without republishing) instead of retrying.
   * Defaults to 5. Set to `Infinity` to disable the cap (events redeliver
   * forever on every nack).
   *
   * Every delivery counts, including a takeover by the reclaim loop after a
   * consumer died without settling. The cap is only checked on a nack, so an
   * event that kills every consumer it reaches is bounded only by a handler
   * that checks `deliveryAttempt` itself, as the evented workflow engine does.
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
   *
   * @deprecated It nacks an event on a timer while its handler may still be
   * running, so a slow handler and the event's redelivery run at the same
   * time. Leave it at 0: renew long-running handlers with `extend`, and the
   * reclaim loop (`reclaimIdleMs`) redelivers the events of a worker that
   * stopped renewing them.
   */
  inFlightTimeoutMs?: number;
  /**
   * Optional logger for diagnostics. When omitted, suppressed errors
   * (BUSYGROUP, malformed payloads, connection-close races) are swallowed
   * silently. When provided, those paths emit `debug`/`warn` entries so
   * operators can see what's happening without noise on the happy path.
   */
  logger?: { debug?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
  /**
   * How long `publish` keeps retrying a write that failed with a transient
   * connection error (or `-LOADING`) before giving up. Defaults to 120000.
   * `0` makes one attempt and never retries.
   */
  publishRetryBudgetMs?: number;
}

/**
 * Thrown when a publish could not reach Redis before the retry budget ran
 * out, including when an attempt had not settled (node-redis parks commands in
 * its offline queue while disconnected).
 */
export class PublishRetryBudgetExhaustedError extends Error {
  constructor(budgetMs: number, options?: { cause?: unknown }) {
    super(`redis-streams: publish did not reach Redis within ${budgetMs}ms`, options);
    this.name = 'PublishRetryBudgetExhaustedError';
  }
}

export class RedisStreamsPubSub extends PubSub implements LeaseProvider {
  // Redis Streams is a pull transport: consumers issue XREADGROUP to read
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
    this.#logger?.warn?.(`redis-streams: numeric replay offset ${offset} is unsupported; falling back to full replay`);
  }

  // Standalone and cluster clients share the command surface this class uses.
  // Every MULTI/EVAL here is single-key and XREADGROUP reads one stream, so
  // commands never cross hash slots; keep it that way or Cluster breaks.
  #writeClient: RedisClientType;
  // Dedupes concurrent cold callers onto a single writer connect(); see
  // #ensureWriterConnected.
  #writerConnecting?: Promise<void>;
  #keyPrefix: string;
  #blockMs: number;
  #maxStreamLength: number;
  #deleteAcknowledgedTopics: ReadonlySet<string>;
  #streamIdleTtlMs: number;
  #reclaimIntervalMs: number;
  #reclaimIdleMs: number;
  #maxDeliveryAttempts: number;
  #inFlightTimeoutMs: number;
  #redeliveryDelayMs: number;
  #publishRetryBudgetMs: number;
  #logger?: RedisStreamsPubSubConfig['logger'];
  // Keyed by `${topic}::${cbId}` so the same callback can be subscribed to
  // multiple topics independently. Without the topic in the key,
  // unsubscribe(otherTopic, cb) would tear down the wrong subscription.
  // Fan-out subscriptions to the same topic share one Subscription, so several
  // keys can point at the same record.
  #subscriptions: Map<string, Subscription> = new Map();
  // The shared fan-out reader per topic, and readers still being opened so
  // concurrent first subscribers to a topic don't each open one.
  #fanoutReaders: Map<string, Subscription> = new Map();
  #pendingFanoutReaders: Map<string, Promise<void>> = new Map();
  // Subscribes that are still wiring up Redis (XGROUP CREATE + reader connect).
  // `unsubscribe` and `close` await these so an unsubscribe issued while the
  // subscribe round trip is in flight tears the subscription down instead of
  // no-oping — otherwise the late-registering subscription (reader connection,
  // blocked read loop) would leak with nothing left to stop it.
  #pendingSubscribes: Map<string, Promise<void>> = new Map();
  /** The in-flight subscribe attempt per key; unsubscribe flips `cancelled` and drops the entry. */
  #pendingAttempts: Map<string, { cancelled: boolean }> = new Map();
  /** Setups the caller abandoned; close() waits for their cleanup before releasing the writer. */
  #cancelledSetups: Set<Promise<void>> = new Set();
  #cbIds: WeakMap<EventCallback, string> = new WeakMap();
  #pendingPublishes: Set<Promise<unknown>> = new Set();
  // Stream nacks waiting out their redelivery backoff. close() wakes them and
  // waits for their republish before releasing the writer.
  #pendingRedeliveries: Set<Promise<void>> = new Set();
  // `localOnly` publishes bypass Redis entirely so values carrying live
  // methods (e.g. `MastraModelOutput` returned from an evented agent run via
  // `workflows-finish`) survive intact. Mirrors the same contract honored by
  // `UnixSocketPubSub` so consumers like `Mastra.__registerInternalWorkflow`
  // get consistent semantics across transports.
  #localCallbacks: Map<string, Map<EventCallback, Set<ReturnType<typeof setTimeout>>>> = new Map();
  #localRetryPolicies = new WeakMap<Set<ReturnType<typeof setTimeout>>, readonly string[]>();
  #closed = false;
  #closeLimitPassed = false;
  /** Called when the time limit of close() passes; see #withinCloseLimit. */
  #closeLimitWaiters: Set<() => void> = new Set();
  /** Set once close() has drained publishes and is about to release the writer. */
  #writerReleased = false;
  #evictionPolicyChecked = false;
  #untrimmedWarnedAt = new Map<string, number>();

  constructor(options: RedisStreamsPubSubConfig = {}) {
    super();
    this.#writeClient = RedisStreamsPubSub.#createWriteClient(options);
    this.#logger = options.logger;
    this.#attachErrorLogger(this.#writeClient, 'write');
    this.#keyPrefix = options.keyPrefix ?? 'mastra:topic';
    this.#blockMs = options.blockMs ?? 1000;
    this.#maxStreamLength = options.maxStreamLength ?? 10_000;
    this.#deleteAcknowledgedTopics = new Set(options.deleteAcknowledgedTopics ?? DEFAULT_DELETE_ACKNOWLEDGED_TOPICS);
    const ttl = options.streamIdleTtlMs ?? DEFAULT_STREAM_IDLE_TTL_MS;
    // Must be a non-negative integer: node-redis serializes the PEXPIRE arg with
    // toString(), and Redis rejects a non-integer/Infinity ('value is not an
    // integer or out of range'). Without this guard a bad value would poison
    // every publish MULTI and be silently swallowed on the nack/recovery
    // paths, so fail fast at construction instead.
    if (!Number.isInteger(ttl) || ttl < 0) {
      throw new Error(`redis-streams: streamIdleTtlMs must be a non-negative integer (milliseconds), got ${ttl}`);
    }
    this.#streamIdleTtlMs = ttl;
    this.#reclaimIntervalMs = options.reclaimIntervalMs ?? 30_000;
    this.#reclaimIdleMs = options.reclaimIdleMs ?? 60_000;
    const cap = options.maxDeliveryAttempts ?? 5;
    if (cap === 0) {
      options.logger?.warn?.(
        'redis-streams: maxDeliveryAttempts=0 is treated as Infinity for back-compat; pass Infinity to disable the cap explicitly.',
      );
      this.#maxDeliveryAttempts = Infinity;
    } else if (cap < 0 || Number.isNaN(cap)) {
      throw new Error(`redis-streams: maxDeliveryAttempts must be >= 1 or Infinity, got ${cap}`);
    } else {
      this.#maxDeliveryAttempts = cap;
    }
    const inFlightTimeout = options.inFlightTimeoutMs ?? 0;
    if (!Number.isFinite(inFlightTimeout) || inFlightTimeout < 0) {
      throw new Error(
        `redis-streams: inFlightTimeoutMs must be a non-negative number (milliseconds), got ${inFlightTimeout}`,
      );
    }
    if (inFlightTimeout > 0) {
      options.logger?.warn?.(
        'redis-streams: inFlightTimeoutMs is deprecated. It redelivers an event while its handler may still be running; renew long handlers with extend() and rely on reclaim (reclaimIdleMs) for workers that stop.',
      );
    }
    this.#inFlightTimeoutMs = inFlightTimeout;
    const redeliveryDelay = options.redeliveryDelayMs ?? 1_000;
    if (!Number.isFinite(redeliveryDelay) || redeliveryDelay < 0) {
      throw new Error(
        `redis-streams: redeliveryDelayMs must be a non-negative number (milliseconds), got ${redeliveryDelay}`,
      );
    }
    this.#redeliveryDelayMs = redeliveryDelay;
    const publishRetryBudget = options.publishRetryBudgetMs ?? PUBLISH_RETRY_BUDGET_MS;
    // The budget arms a timer, and Node turns a delay it cannot represent
    // (NaN, Infinity, above 2^31-1) into 1 ms, which would fail healthy publishes.
    if (!Number.isFinite(publishRetryBudget) || publishRetryBudget < 0 || publishRetryBudget > MAX_TIMER_MS) {
      throw new Error(
        `redis-streams: publishRetryBudgetMs must be a number of milliseconds from 0 to ${MAX_TIMER_MS}, got ${publishRetryBudget}`,
      );
    }
    this.#publishRetryBudgetMs = publishRetryBudget;
  }

  /**
   * Resolve the shared writer client from config. Exactly one connection
   * source is allowed: an injected `client`, `cluster` options, or the
   * standalone `url`/`redisOptions` pair (the default).
   */
  static #createWriteClient(options: RedisStreamsPubSubConfig): RedisClientType {
    const sources = [
      options.client && 'client',
      options.cluster && 'cluster',
      (options.url ?? options.redisOptions) && 'url/redisOptions',
    ].filter(Boolean);
    if (sources.length > 1) {
      throw new Error(`redis-streams: ${sources.join(', ')} are mutually exclusive; pass only one connection source`);
    }
    if (options.client) {
      if (options.client.isOpen) {
        throw new Error('redis-streams: `client` must not be connected; the pubsub owns its connection lifecycle');
      }
      return options.client as RedisClientType;
    }
    if (options.cluster) {
      return createCluster(withoutCommandTimeout(options.cluster)) as unknown as RedisClientType;
    }
    const url = options.url ?? options.redisOptions?.url ?? 'redis://localhost:6379';
    return createClient(withoutCommandTimeout({ ...options.redisOptions, url })) as RedisClientType;
  }

  /**
   * A fresh, unconnected client with the writer's configuration. Each reader
   * (one per fan-out topic, one per grouped subscription) needs its own
   * because XREADGROUP BLOCK holds the connection.
   */
  #createReadClient(): RedisClientType {
    return this.#writeClient.duplicate() as RedisClientType;
  }

  /**
   * Attach the `'error'` listener node-redis requires on every client. Without
   * one, a mid-life socket close makes the client emit an unhandled `'error'`,
   * which (per EventEmitter semantics) throws from inside RedisSocket's error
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
  #attachErrorLogger(client: RedisClientType, role: 'write' | 'read', extra: Record<string, unknown> = {}): void {
    let lastWarnAt = 0;
    client.on('error', err => {
      const now = Date.now();
      if (now - lastWarnAt < 30_000) return;
      lastWarnAt = now;
      this.#logger?.warn?.(`redis-streams: ${role} client connection error (node-redis will reconnect)`, {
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

  /** Lazily connect the shared writer client. Idempotent and safe under concurrent callers. */
  async #ensureWriterConnected(): Promise<void> {
    // node-redis flips `isOpen` true synchronously inside connect(), BEFORE the
    // socket is ready (standalone) or slot discovery has finished (cluster). So
    // while the initial connect is in flight, `isOpen` alone would let a second
    // caller through to issue commands; on a Cluster client that crashes in
    // slot lookup ("Cannot read properties of undefined (reading 'master')").
    // Check the in-flight promise first so every cold caller awaits the same
    // connect(). Outside that window we still gate on `isOpen` (not `isReady`)
    // so node-redis's own automatic mid-life reconnect is never fought with a
    // second connect().
    if (!this.#writerConnecting && this.#writeClient.isOpen) return;
    if (!this.#writerConnecting) {
      this.#writerConnecting = connectWithin(this.#writeClient, 'write', () => this.#writerReleased)
        .then(() => {
          if (!this.#evictionPolicyChecked) {
            this.#evictionPolicyChecked = true;
            void this.#warnOnEvictingPolicy();
          }
        })
        .finally(() => {
          // Clear so a failed initial connect can be retried on the next call.
          this.#writerConnecting = undefined;
        });
    }
    return this.#writerConnecting;
  }

  /**
   * Consumer-group state, lease keys and TTL'd streams are all live data. A
   * server with `maxmemory` set and any policy other than `noeviction` deletes
   * them under memory pressure (silently losing events and leases), so warn
   * once. INFO rather than CONFIG GET because managed Redis often blocks CONFIG.
   */
  async #warnOnEvictingPolicy(): Promise<void> {
    try {
      const client = this.#writeClient as unknown as Partial<Pick<RedisClusterType, 'masters'>>;
      const reply = Array.isArray(client.masters)
        ? await (this.#writeClient as unknown as RedisClusterType).sendCommand(undefined, true, ['INFO', 'memory'])
        : await this.#writeClient.sendCommand(['INFO', 'memory']);
      const policy = evictingMaxmemoryPolicy(String(reply));
      if (!policy) return;
      const warn = this.#logger?.warn ? this.#logger.warn.bind(this.#logger) : console.warn;
      warn(
        `redis-streams: Redis maxmemory-policy is "${policy}". Under memory pressure Redis will evict ` +
          `pubsub keys (TTL'd streams, consumer groups, lease keys), losing events and leases. ` +
          `Set maxmemory-policy to "noeviction".`,
      );
    } catch (err) {
      this.#logger?.debug?.('redis-streams: maxmemory-policy check failed', {
        err: err instanceof Error ? err.message : String(err),
      });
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
   * finished run's stream sits in Redis for the full backstop.
   *
   * A configured `streamIdleTtlMs` still caps every topic, so lowering it
   * lowers these too, and `0` disables expiry everywhere as documented.
   */
  #idleTtlFor(topic: string): number {
    if (this.#streamIdleTtlMs === 0) return 0;
    const scoped = streamTopicIdleTtlMs(topic);
    return scoped === undefined ? this.#streamIdleTtlMs : Math.min(scoped, this.#streamIdleTtlMs);
  }

  /**
   * Acknowledge an entry for the subscription's group, after republishing
   * `payload` when given. On a topic listed in `deleteAcknowledgedTopics` the
   * entry is also deleted once no group needs it; elsewhere it stays for late
   * subscribers, bounded by MAXLEN. Returns false, having changed nothing,
   * when this consumer no longer holds the entry.
   */
  async #settle(sub: Subscription, streamId: string, payload = ''): Promise<boolean> {
    const listed = this.#deleteAcknowledgedTopics.has(sub.topic);
    // Nothing claims from a fan-out group's only consumer, so it always holds
    // its entries; spare high-rate topics such as agent streams the script.
    if (!sub.isGrouped && !payload && !listed) {
      await this.#writeClient.xAck(sub.streamKey, sub.group, streamId);
      return true;
    }
    const [held, length] = (await this.#writeClient.eval(SETTLE_IF_HELD_SCRIPT, {
      keys: [sub.streamKey],
      arguments: [
        sub.group,
        sub.consumer,
        streamId,
        payload,
        String(this.#idleTtlFor(sub.topic)),
        String(this.#maxStreamLength > 0 ? this.#maxStreamLength : 0),
        listed ? '1' : '0',
      ],
    })) as [number, number];
    this.#warnUntrimmed(sub.topic, length);
    if (held !== 1) {
      this.#logger?.debug?.('redis-streams: entry not held by this consumer (reclaimed or already settled); ignored', {
        topic: sub.topic,
        group: sub.group,
        streamId,
      });
    }
    return held === 1;
  }

  /** At most once a minute per topic: the stream keeps growing until the groups catch up. */
  #warnUntrimmed(topic: string, length: number): void {
    if (!length) return;
    const now = Date.now();
    if (now - (this.#untrimmedWarnedAt.get(topic) ?? 0) < 60_000) return;
    this.#untrimmedWarnedAt.set(topic, now);
    this.#logger?.warn?.(
      `redis-streams: stream holds ${length} entries, over maxStreamLength (${this.#maxStreamLength}); entries a consumer group still needs are not trimmed`,
      { topic },
    );
  }

  /**
   * Destroy a fan-out subscription's private group. On a topic listed in
   * `deleteAcknowledgedTopics` this also trims the entries only that group
   * was keeping.
   */
  #destroyFanoutGroup(topic: string, streamKey: string, group: string): Promise<unknown> {
    if (!this.#deleteAcknowledgedTopics.has(topic)) {
      return this.#writeClient.xGroupDestroy(streamKey, group);
    }
    return this.#writeClient.eval(DESTROY_GROUP_AND_TRIM_SCRIPT, { keys: [streamKey], arguments: [group] });
  }

  /** The Redis key of `topic`'s stream, for read-only inspection (e.g. `XINFO GROUPS`). */
  streamKey(topic: string): string {
    return this.#streamKey(topic);
  }

  /**
   * A new, unconnected client with this pubsub's connection options, for health checks that must
   * not queue behind pub/sub traffic. Commands fail fast while disconnected instead of queueing.
   * The caller owns it: connect it, and close it when done.
   */
  createMonitorClient(): RedisClientType {
    const cluster = this.#writeClient as unknown as Partial<Pick<RedisClusterType, '_options'>>;
    if (cluster._options) {
      // A cluster's node clients take their options from `defaults`, not the root.
      const duplicate = (this.#writeClient as unknown as RedisClusterType).duplicate({
        defaults: { ...cluster._options.defaults, disableOfflineQueue: true },
      });
      return duplicate as unknown as RedisClientType;
    }
    return this.#writeClient.duplicate({ disableOfflineQueue: true }) as RedisClientType;
  }

  async publish(
    topic: string,
    event: Omit<Event, 'id' | 'createdAt'>,
    options?: { localOnly?: boolean },
  ): Promise<void> {
    if (this.#closed) throw new Error('RedisStreamsPubSub: cannot publish on closed client');

    // `localOnly` events stay entirely within the publishing process. They are
    // never serialized through Redis, so live values on the payload (e.g.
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
    const streamKey = this.#streamKey(topic);
    const idleTtlMs = this.#idleTtlFor(topic);
    // Serialized once so every attempt sends the same bytes.
    const serialized = JSON.stringify(payload);
    const budgetMs = this.#publishRetryBudgetMs;
    // No budget: one attempt, bounded only by the client's own timeout.
    if (budgetMs === 0) return this.#xaddEvent(topic, streamKey, serialized, idleTtlMs);
    // A retry after a lost reply can append the event twice with the same event
    // id. Every event is handled as an at-least-once delivery.
    const deadline = Date.now() + budgetMs;
    let lastError: unknown;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw lastError ?? new PublishRetryBudgetExhaustedError(budgetMs);
      // While disconnected, node-redis parks commands in its offline queue
      // until its command timeout runs out (never, unless the caller set
      // one), so each attempt is also bounded by what is left of the budget.
      // Running out is final: the caller nacks as before.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const budgetExhausted = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new PublishRetryBudgetExhaustedError(budgetMs, { cause: lastError })),
          remaining,
        );
      });
      try {
        return await Promise.race([this.#xaddEvent(topic, streamKey, serialized, idleTtlMs), budgetExhausted]);
      } catch (error) {
        const left = deadline - Date.now();
        if (!isTransientPublishError(error) || this.#closed || left <= 0) throw error;
        lastError = error;
        // Never sleep past the deadline.
        await new Promise(resolve => setTimeout(resolve, Math.min(PUBLISH_RETRY_DELAY_MS, left)));
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async #xaddEvent(topic: string, streamKey: string, event: string, idleTtlMs: number): Promise<void> {
    if (this.#deleteAcknowledgedTopics.has(topic)) {
      const length = await this.#writeClient.eval(APPEND_SCRIPT, {
        keys: [streamKey],
        arguments: [event, String(idleTtlMs), String(this.#maxStreamLength > 0 ? this.#maxStreamLength : 0)],
      });
      this.#warnUntrimmed(topic, Number(length));
      return;
    }
    const xaddOptions = this.#xaddTrimOptions();
    // When a TTL is configured the write and its PEXPIRE run in one MULTI
    // transaction. A detached PEXPIRE could fail or be skipped (process exit)
    // after a successful XADD — and on the *last* write before a topic is
    // abandoned there is no "next write" to self-heal, leaving an immortal
    // stream despite the TTL. Atomicity closes that window.
    const promise =
      idleTtlMs > 0
        ? this.#writeClient
            .multi()
            .xAdd(streamKey, '*', { event }, xaddOptions)
            .pExpire(streamKey, idleTtlMs)
            .exec()
            .then(replies => {
              // XADD in the same transaction guarantees the key exists, so
              // PEXPIRE must reply 1; anything else means the TTL backstop is
              // not actually armed for this stream.
              if (Number(replies[1]) !== 1) {
                this.#logger?.warn?.('redis-streams: PEXPIRE inside publish MULTI did not apply', {
                  streamKey,
                  reply: String(replies[1]),
                });
              }
            })
        : this.#writeClient.xAdd(streamKey, '*', { event }, xaddOptions);
    await promise;
  }

  #xaddTrimOptions(): XaddTrimOptions {
    if (this.#maxStreamLength <= 0) return {};
    return { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: this.#maxStreamLength } };
  }

  async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
    if (this.#closed) throw new Error('RedisStreamsPubSub: cannot subscribe on closed client');
    const key = this.#subKey(topic, cb);
    if (this.#subscriptions.has(key)) return; // idempotent: same (topic, cb) already subscribed
    const pending = this.#pendingSubscribes.get(key);
    if (pending) return pending; // idempotent: same (topic, cb) subscribe already in flight

    // Register synchronously so an unsubscribe/close racing this subscribe can
    // find and await it. `#doSubscribe` runs synchronously up to its first
    // await, which keeps the localOnly registration guarantee documented there.
    const attempt = { cancelled: false };
    const promise: Promise<void> = this.#doSubscribe(topic, cb, key, options, attempt)
      // A cancelled setup cleans up only what it built itself, so nothing is left to tear
      // down here. Its errors are not the caller's to handle: the caller already left.
      .catch(err => {
        if (!attempt.cancelled) throw err;
      })
      .finally(() => {
        this.#cancelledSetups.delete(promise);
        if (this.#pendingSubscribes.get(key) !== promise) return;
        this.#pendingSubscribes.delete(key);
        this.#pendingAttempts.delete(key);
      });
    this.#pendingSubscribes.set(key, promise);
    this.#pendingAttempts.set(key, attempt);
    return promise;
  }

  async #doSubscribe(
    topic: string,
    cb: EventCallback,
    key: string,
    options: SubscribeOptions | undefined,
    attempt: { cancelled: boolean },
  ): Promise<void> {
    // Register for `localOnly` delivery before wiring up the Redis reader so a
    // racing publisher in the same process never misses this subscriber.
    let localBucket = this.#localCallbacks.get(topic);
    if (!localBucket) {
      localBucket = new Map();
      this.#localCallbacks.set(topic, localBucket);
    }
    const timers = new Set<ReturnType<typeof setTimeout>>();
    localBucket.set(cb, timers);
    if (options?.uncappedEventTypes) this.#localRetryPolicies.set(timers, options.uncappedEventTypes);

    try {
      await this.#ensureWriterConnected();
      // Unsubscribed while waiting on the writer: don't open a reader.
      if (attempt.cancelled) return;

      const groupAnchor = options?.startFrom === 'latest' ? '$' : '0';
      if (options?.group) {
        const sub = await this.#openSubscription(topic, cb, options.group, groupAnchor, attempt);
        // Unsubscribed while the group and reader were being set up: close the reader unread.
        if (attempt.cancelled) return await this.#discardSubscription(sub);
        sub.uncappedEventTypes = options.uncappedEventTypes;
        this.#subscriptions.set(key, sub);
        sub.loop = this.#runReadLoop(sub);
        this.#startReclaimLoop(sub);
        return;
      }

      // Fan-out: every subscriber to this topic in this instance shares one
      // consumer group and reader. Join the topic's reader if one is open (or
      // being opened); otherwise open it.
      for (;;) {
        if (attempt.cancelled) return;
        const reader = this.#fanoutReaders.get(topic);
        if (reader) return await this.#joinFanoutReader(reader, cb, key, groupAnchor, attempt);
        const pending = this.#pendingFanoutReaders.get(topic);
        if (!pending) break;
        // Settles only once the opener has published its reader or finished cancelling.
        await pending;
      }
      // The pending entry covers the whole setup, including a cancelled opener closing its
      // reader, so waiters never spin on an opener that has settled but not cleaned up.
      let entry: Promise<void> | undefined;
      const opening = (async () => {
        try {
          const sub = await this.#openSubscription(topic, cb, undefined, groupAnchor, attempt);
          // Unsubscribed while the reader was opening: close it unread. Waiters find no
          // reader once the pending entry clears and open their own.
          if (attempt.cancelled) return await this.#discardSubscription(sub);
          // Register in the same tick the pending entry is cleared, so a
          // subscriber waiting on it finds the reader and joins it.
          this.#fanoutReaders.set(topic, sub);
          this.#subscriptions.set(key, sub);
          sub.loop = this.#runReadLoop(sub);
          this.#startReclaimLoop(sub);
        } finally {
          if (this.#pendingFanoutReaders.get(topic) === entry) this.#pendingFanoutReaders.delete(topic);
        }
      })();
      entry = opening.catch(() => {});
      this.#pendingFanoutReaders.set(topic, entry);
      await opening;
    } catch (err) {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      if (this.#localCallbacks.get(topic)?.get(cb) === timers) {
        localBucket.delete(cb);
        if (localBucket.size === 0) this.#localCallbacks.delete(topic);
      }
      throw err;
    }
  }

  /**
   * Add a callback to a topic's open fan-out reader. The reader may already
   * have delivered entries this subscriber should see (`startFrom: 'earliest'`)
   * or still be catching up on entries it should not (`startFrom: 'latest'`),
   * so the new member buffers live entries while its starting point is
   * resolved, replays what it missed, then switches to live delivery.
   */
  async #joinFanoutReader(
    sub: Subscription,
    cb: EventCallback,
    key: string,
    anchor: '0' | '$',
    attempt: { cancelled: boolean },
  ): Promise<void> {
    const member: FanoutMember = { joining: [] };
    sub.members.set(cb, member);
    // A caller that unsubscribed mid-join gets nothing more, including replayed entries.
    const active = () => sub.members.get(cb) === member && !sub.stopped && !attempt.cancelled;

    try {
      if (anchor === '$') {
        // Skip everything already in the stream, even entries the shared
        // reader has not reached yet.
        const [tail] = (await this.#writeClient.xRevRange(sub.streamKey, '+', '-', { COUNT: 1 })) ?? [];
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
            const page =
              (await this.#writeClient.xRange(sub.streamKey, start, boundary, { COUNT: TRIM_PAGE_SIZE })) ?? [];
            for (const entry of page) {
              if (!active()) break;
              this.#deliverDetached(sub, cb, entry.message);
            }
            if (page.length < TRIM_PAGE_SIZE) break;
            start = `(${page[page.length - 1]!.id}`;
          }
        }
      }
    } catch (err) {
      if (sub.members.get(cb) === member) sub.members.delete(cb);
      // The others may have left meanwhile. Not awaited, so the caller gets the error at
      // once; close() waits for it.
      if (sub.members.size === 0 && !sub.teardown) {
        const retiring = this.#retireReader(sub).finally(() => this.#cancelledSetups.delete(retiring));
        this.#cancelledSetups.add(retiring);
      }
      throw err;
    }

    // Registered only once the join is done: the caller left while it ran, so drop this
    // member without touching a replacement that has since joined for the same callback.
    if (attempt.cancelled) {
      if (sub.members.get(cb) === member) sub.members.delete(cb);
      // The member that left may have been the one keeping the reader open.
      if (sub.members.size === 0 && !sub.teardown) await this.#retireReader(sub);
      return;
    }
    if (!active()) return;
    this.#subscriptions.set(key, sub);
    const buffered = member.joining ?? [];
    for (const entry of buffered) {
      // A callback may unsubscribe from one of these entries.
      if (!active()) break;
      if (member.skipThrough && compareStreamIds(entry.id, member.skipThrough) <= 0) continue;
      this.#deliverDetached(sub, cb, entry.fields);
    }
    // `skipThrough` stays set: the reader may still be dispatching a batch read
    // before this member joined (already replayed), or lagging behind a
    // `latest` member's starting point. resetPosition clears it.
    member.joining = undefined;
  }

  async #openSubscription(
    topic: string,
    cb: EventCallback,
    groupName: string | undefined,
    groupAnchor: '0' | '$',
    attempt: { cancelled: boolean },
  ): Promise<Subscription> {
    const isGrouped = groupName !== undefined;
    // Trimming tells a private fan-out group from a caller's by this shape, and
    // skips the private ones. A caller's group under such a name would lose
    // entries it still needs.
    if (groupName !== undefined && FANOUT_GROUP_NAME.test(groupName)) {
      throw new Error(
        `redis-streams: group "${groupName}" is reserved: names of the form __fanout-<uuid> belong to subscriptions without a group`,
      );
    }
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
        // lingers in Redis forever. When the group already exists (a sibling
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
      this.#logger?.debug?.('redis-streams: consumer group already exists', { topic, group });
    }

    // Unsubscribed while the group was being created: open no reader, and remove the
    // private fan-out group nothing will read from.
    if (attempt.cancelled) {
      if (!isGrouped) {
        await this.#withinCloseLimit(this.#destroyFanoutGroup(topic, streamKey, group)).catch(destroyErr => {
          this.#logger?.debug?.('redis-streams: xGroupDestroy failed', { topic, group, error: errorText(destroyErr) });
        });
      }
      throw new Error('redis-streams: subscribe cancelled');
    }

    // Each reader (per fan-out topic, per grouped subscription) gets a
    // dedicated connection because XREADGROUP with BLOCK > 0 holds the
    // connection until a message arrives.
    const readClient = this.#createReadClient();
    this.#attachErrorLogger(readClient, 'read', { topic });
    try {
      await connectWithin(readClient, 'read');
    } catch (err) {
      // No Subscription exists yet, so #stopSubscription will never destroy
      // this fan-out group. Without this, every retry would leave one behind.
      // Not awaited: if Redis froze, this command stalls too, and the caller
      // must still get the timeout instead of hanging.
      if (!isGrouped) {
        void this.#destroyFanoutGroup(topic, streamKey, group).catch(destroyErr => {
          this.#logger?.debug?.('redis-streams: xGroupDestroy failed', { topic, group, error: errorText(destroyErr) });
        });
      }
      throw err;
    }

    const sub: Subscription = {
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
      stopped: false,
      loop: undefined,
      reclaimTimer: undefined,
      inFlight: new Map(),
    };

    // Await this: a fire-and-forget capture would let an immediate unsubscribe()
    // race it and lose the benefit. One extra round trip per reader, not per read.
    await this.#captureReaderId(sub, true);
    // A reconnect gives the reader a new connection id. Forget the old one at
    // once, and let the read loop fetch the new one ahead of its next read. A
    // standalone client emits `reconnecting`, a cluster `node-reconnecting`.
    // The reader is discarded with the subscription, so like the error logger
    // these listeners are never removed.
    const onReconnecting = () => {
      sub.readerClientId = undefined;
      sub.readerIdStale = true;
    };
    readClient.on('reconnecting', onReconnecting);
    readClient.on('node-reconnecting', onReconnecting);
    return sub;
  }

  /**
   * Best effort: an uncaptured id just means stop waits out the block as before.
   * `bounded` caps an awaited capture so a wedged server cannot hang subscribe().
   */
  async #captureReaderId(sub: Subscription, bounded: boolean): Promise<void> {
    const args = ['CLIENT', 'ID'];
    try {
      sub.readerClientId = bounded
        ? await sendBounded<number>(sub.readClient, sub.streamKey, args, CONTROL_COMMAND_TIMEOUT_MS)
        : await sendToStreamNode<number>(sub.readClient, sub.streamKey, args);
    } catch (err) {
      this.#logger?.debug?.('redis-streams: CLIENT ID failed', { topic: sub.topic, err: errorText(err) });
    }
  }

  /**
   * Periodically reclaim idle pending entries in this subscription's group so that
   * messages a crashed/stuck consumer read but never acked get redelivered to
   * a live sibling. Fan-out groups are private to one consumer, so there is no
   * sibling to claim from and the XPENDING/XCLAIM scan is skipped for them; the
   * loop still runs so `inFlightTimeoutMs` can recover a hung handler, which is
   * the only recovery path a single-consumer group has.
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
        let start = '-';
        for (;;) {
          const page = await this.#writeClient.xPendingRange(sub.streamKey, sub.group, start, '+', RECLAIM_PAGE_SIZE, {
            IDLE: this.#reclaimIdleMs,
          });
          for (const p of page) {
            const id = String(p.id);
            if (sub.inFlight.has(id)) continue;
            ids.push(id);
            if (ids.length >= RECLAIM_PAGE_SIZE) break;
          }
          if (page.length < RECLAIM_PAGE_SIZE || ids.length >= RECLAIM_PAGE_SIZE) break;
          start = `(${String(page[page.length - 1]!.id)}`;
        }
        // The claim re-checks min-idle atomically, so an entry a sibling
        // claimed after the listing above is left out, unless it has gone idle
        // again since. Each claimed entry's delivery count is read in the same
        // script as its claim, so it includes the sibling's delivery either
        // way, and goes to #deliverMessage (see there for why the count is
        // split between Redis and the payload). Trimmed entries are left out:
        // Redis >= 7.0 drops them from the PEL as part of the claim, so there
        // is nothing to deliver. (Redis 6 leaves them pending, which is why
        // the package requires 7.0+; otherwise trimmed ids would be re-listed
        // forever.)
        const claimed =
          ids.length === 0
            ? []
            : ((await this.#writeClient.eval(CLAIM_WITH_DELIVERIES_SCRIPT, {
                keys: [sub.streamKey],
                arguments: [sub.group, sub.consumer, String(this.#reclaimIdleMs), ...ids],
              })) as Array<[string, string[], number]>);
        for (const [id, flatFields, deliveries] of claimed) {
          const fields: Record<string, string> = {};
          for (let i = 0; i + 1 < flatFields.length; i += 2) fields[flatFields[i]!] = flatFields[i + 1]!;
          await this.#deliverMessage(sub, id, fields, deliveries - 1);
        }
      } catch (err) {
        this.#logger?.debug?.('redis-streams: reclaim failed', {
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
      this.#logger?.warn?.('redis-streams: handler exceeded inFlightTimeoutMs; nacking on its behalf', {
        topic: sub.topic,
        group: sub.group,
        streamId,
        inFlightMs: Date.now() - entry.since,
      });
      // The local marker is not proof of ownership: once the entry has been
      // idle >= reclaimIdleMs a sibling may have claimed it, or it may have
      // been acked outright. `expire` verifies ownership and settles in one
      // atomic Redis step, honours maxDeliveryAttempts, and removes the entry
      // from `inFlight` either way.
      await entry.expire();
    }
  }

  async unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    const localBucket = this.#localCallbacks.get(topic);
    if (localBucket) {
      const timers = localBucket.get(cb);
      if (timers) {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
      }
      localBucket.delete(cb);
      if (localBucket.size === 0) this.#localCallbacks.delete(topic);
    }

    const key = this.#subKey(topic, cb);
    // A subscribe for this (topic, cb) may still be mid-flight. Mark it cancelled
    // instead of waiting on Redis: the setup stops opening a reader, and tears
    // down whatever it already built once it settles.
    const attempt = this.#pendingAttempts.get(key);
    if (attempt) {
      attempt.cancelled = true;
      const setup = this.#pendingSubscribes.get(key);
      if (setup) this.#cancelledSetups.add(setup);
      // Drop the entry so a fresh subscribe for this (topic, cb) starts its own setup.
      this.#pendingSubscribes.delete(key);
      this.#pendingAttempts.delete(key);
      // A join registers before its setup promise settles; tear that registration down too.
      if (!this.#subscriptions.has(key)) return;
    }
    const sub = this.#subscriptions.get(key);
    if (!sub) return;
    if (sub.teardown) return sub.teardown;

    if (sub.members.size > 1 && sub.members.delete(cb)) {
      // Other members keep the reader. Entries handed to this member no
      // longer wait on it.
      this.#subscriptions.delete(key);
      for (const settle of [...sub.settling.values()]) void settle(cb);
      return;
    }

    // Last member: close the reader. The member stays attached so entries an
    // already-issued read returns are still delivered to it.
    sub.teardown = this.#retireReader(sub).finally(() => {
      this.#subscriptions.delete(key);
    });
    return sub.teardown;
  }

  /** Stop a reader that has no members left. A subscriber arriving from now on opens a fresh reader. */
  #retireReader(sub: Subscription): Promise<void> {
    if (this.#fanoutReaders.get(sub.topic) === sub) this.#fanoutReaders.delete(sub.topic);
    sub.stopped = true;
    // Nacks waiting out a redelivery backoff republish now rather than hold
    // up shutdown; close() waits for those republishes before the writer goes.
    for (const wake of [...sub.backoffs]) wake();
    if (sub.reclaimTimer) {
      clearTimeout(sub.reclaimTimer);
      sub.reclaimTimer = undefined;
    }
    sub.teardown ??= this.#stopSubscription(sub);
    return sub.teardown;
  }

  /**
   * Cancel a reader's blocking XREADGROUP so its connection can close promptly.
   * Best effort and bounded: it is skipped when there is no current reader id,
   * when the reader is reconnecting (nothing is blocked; disconnect destroys it
   * at once), or when the writer cannot send right now (closed, released, or
   * reconnecting — the command would only queue). Otherwise it gets at most
   * CONTROL_COMMAND_TIMEOUT_MS, capped at the block itself. Any failure,
   * including a CLIENT UNBLOCK denied by ACL rules, falls back to waiting out
   * the block.
   */
  async #cancelBlockingRead(sub: Subscription): Promise<void> {
    if (sub.readerClientId === undefined || isReconnecting(sub.readClient)) return;
    if (this.#writerReleased || !this.#writeClient.isOpen || isReconnecting(this.#writeClient)) return;
    try {
      await sendBounded(
        this.#writeClient,
        sub.streamKey,
        ['CLIENT', 'UNBLOCK', String(sub.readerClientId), 'TIMEOUT'],
        Math.min(CONTROL_COMMAND_TIMEOUT_MS, this.#blockMs),
      );
    } catch (err) {
      this.#logger?.debug?.('redis-streams: CLIENT UNBLOCK failed', { topic: sub.topic, err: errorText(err) });
    }
  }

  async #discardSubscription(sub: Subscription): Promise<void> {
    sub.stopped = true;
    await this.#stopSubscription(sub);
  }

  async #stopSubscription(sub: Subscription): Promise<void> {
    // Cancel the in-flight blocking XREADGROUP: unblock the reader so it returns
    // at once, then close it. CLIENT UNBLOCK only affects a client that is
    // actually blocked, so a reply already on its way is still returned and
    // drained below.
    await this.#cancelBlockingRead(sub);

    // From here on, close() stops waiting for a server that does not answer.
    try {
      if (!(await this.#withinCloseLimit(disconnect(sub.readClient)))) sub.readClient.destroy();
    } catch (err) {
      this.#logger?.debug?.('redis-streams: reader quit failed', {
        topic: sub.topic,
        err: err instanceof Error ? err.message : err,
      });
    }

    if (sub.loop) {
      try {
        await this.#withinCloseLimit(sub.loop);
      } catch (err) {
        // loop exits naturally when readClient closes; surface only at debug.
        this.#logger?.debug?.('redis-streams: read loop exited with error', {
          topic: sub.topic,
          err: err instanceof Error ? err.message : err,
        });
      }
    }

    // Clearing the timer prevents future claims, but an issued claim still owns work.
    if (sub.reclaimLoop) await this.#withinCloseLimit(sub.reclaimLoop);

    // For fan-out, drop the private group entirely so the stream can be reclaimed.
    // While the writer reconnects the command waits in its queue. If the server is
    // not back before the limit, the group stays until the stream expires.
    if (!sub.isGrouped) {
      try {
        await this.#withinCloseLimit(this.#destroyFanoutGroup(sub.topic, sub.streamKey, sub.group));
      } catch (err) {
        this.#logger?.debug?.('redis-streams: xGroupDestroy failed', {
          topic: sub.topic,
          group: sub.group,
          err: err instanceof Error ? err.message : err,
        });
      }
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
   * This is the Redis implementation of the optional `clearTopic` hook that
   * consumers (e.g. `DurableAgent`) call to free a topic once its lifecycle is
   * over — without it, a persistent backend accumulates every finished run's
   * stream until Redis exhausts its memory.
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
      await this.#writeClient.del(this.#streamKey(topic));
      // Redis stream IDs can restart below the last delivered ID after DEL.
      // Attached subscribers therefore recover this known-new stream from its
      // beginning instead of anchoring past newly published entries.
      for (const sub of this.#subscriptions.values()) {
        if (sub.topic === topic) resetPosition(sub);
      }
    } catch (err) {
      // warn, not debug: a failed delete means the memory leak clearTopic
      // exists to prevent is silently recurring for this topic.
      this.#logger?.warn?.('redis-streams: clearTopic failed', {
        topic,
        err: err instanceof Error ? err.message : err,
      });
    }
  }

  /**
   * Deletes a run's entries with `XDEL`: pages through the stream with `XRANGE`
   * and matches each entry's `runId`. With `producedBefore`, only unpinned
   * entries produced at or before it are deleted. Entries of other runs,
   * including those published by other processes, are untouched.
   */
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
      // Stop at the newest entry there is now: the run may still be publishing.
      const [tail] = (await this.#writeClient.xRevRange(streamKey, '+', '-', { COUNT: 1 })) ?? [];
      if (!tail) return;
      let start = '-';
      for (;;) {
        const page = (await this.#writeClient.xRange(streamKey, start, tail.id, { COUNT: TRIM_PAGE_SIZE })) ?? [];
        const ids: string[] = [];
        for (const entry of page) {
          if (!entry) continue;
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
            // An unparseable entry can't belong to this run.
          }
        }
        if (ids.length > 0) await this.#writeClient.xDel(streamKey, ids);
        if (page.length < TRIM_PAGE_SIZE) break;
        start = `(${page[page.length - 1]!.id}`;
      }
    } catch (err) {
      this.#logger?.warn?.('redis-streams: trimTopic failed', {
        topic,
        err: err instanceof Error ? err.message : err,
      });
    }
  }

  /**
   * Lease key used in Redis. Distinct prefix from streams so leases and
   * streams can't collide on key namespace.
   */
  #leaseKey(key: string): string {
    return `${this.#keyPrefix}:lease:${key}`;
  }

  /**
   * Atomic claim via SET NX PX. Idempotent for the same owner: if the
   * current value is already this owner, we refresh the TTL instead of
   * failing. Cross-process callers race here; Redis serializes them.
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
    // Redis too, or the process that gets the redelivery finds the lease held.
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

  /** A server replaying its dataset after a restart answers `LOADING` to every client. */
  isUnavailableToAll(error: unknown): boolean {
    return isLoadingError(error);
  }

  /** Let #withinCloseLimit give up CLOSE_TIMEOUT_MS from now. */
  #startCloseLimit(): ReturnType<typeof setTimeout> {
    this.#closeLimitPassed = false;
    return setTimeout(() => this.#endCloseLimit(), CLOSE_TIMEOUT_MS);
  }

  #endCloseLimit(): void {
    this.#closeLimitPassed = true;
    for (const giveUp of this.#closeLimitWaiters) giveUp();
  }

  /** Wait for `work`, but not past the time limit of a close(). Returns whether it settled. */
  async #withinCloseLimit(work: Promise<unknown>): Promise<boolean> {
    let giveUp!: () => void;
    const limit = new Promise<boolean>(resolve => (giveUp = () => resolve(false)));
    if (this.#closeLimitPassed) giveUp();
    this.#closeLimitWaiters.add(giveUp);
    try {
      return await Promise.race([work.then(() => true), limit]);
    } finally {
      this.#closeLimitWaiters.delete(giveUp);
    }
  }

  /**
   * Disconnect all clients and stop all subscription loops.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const callbacks of this.#localCallbacks.values()) {
      for (const timers of callbacks.values()) {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
      }
    }
    this.#localCallbacks.clear();
    const cleanupTimer = this.#startCloseLimit();

    // Let in-flight subscribes finish registering before the snapshot below,
    // so a subscription that lands mid-close is torn down rather than leaked.
    // Abandoned setups also finish their cleanup (closing readers, destroying private
    // groups) before the writer is released.
    // A loop, because a setup that fails can add the teardown of its reader.
    while (this.#pendingSubscribes.size > 0 || this.#cancelledSetups.size > 0) {
      const setups = Promise.allSettled([...this.#pendingSubscribes.values(), ...this.#cancelledSetups]);
      if (await this.#withinCloseLimit(setups)) continue;
      // Too late to wait: whatever still finishes discards what it built.
      for (const attempt of this.#pendingAttempts.values()) attempt.cancelled = true;
      break;
    }

    // Walk the actual subscriptions and pass the original topic through so
    // unsubscribe's key lookup works.
    const subs = new Set(this.#subscriptions.values());
    await Promise.all([...subs].flatMap(sub => [...sub.members.keys()].map(cb => this.unsubscribe(sub.topic, cb))));
    if (this.#pendingRedeliveries.size > 0) {
      await this.#withinCloseLimit(Promise.allSettled([...this.#pendingRedeliveries]));
    }
    clearTimeout(cleanupTimer);

    // Let publishes that were accepted before close() reach the stream. A
    // workflow's terminal event is often the last thing written before
    // shutdown; quitting the writer under it would drop the event and reject
    // the caller with a ClosingError.
    await this.flush();

    this.#writerReleased = true;
    if (this.#writeClient.isOpen) {
      // Its own limit, so acks still on the wire are not cut off after a long flush.
      const quitTimer = this.#startCloseLimit();
      try {
        if (!(await this.#withinCloseLimit(disconnect(this.#writeClient)))) this.#writeClient.destroy();
      } catch (err) {
        this.#logger?.debug?.('redis-streams: writer quit failed', {
          err: err instanceof Error ? err.message : err,
        });
      } finally {
        clearTimeout(quitTimer);
        // A setup given up on above must not wait for the server when it discards its reader.
        this.#endCloseLimit();
      }
    }
  }

  async #runReadLoop(sub: Subscription): Promise<void> {
    while (!sub.stopped) {
      if (sub.readerIdStale) {
        // Queued ahead of the read below, so it is answered before the block.
        sub.readerIdStale = false;
        void this.#captureReaderId(sub, false);
      }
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
          try {
            // One script, because MKSTREAM recreates an (empty) stream key: a
            // detached PEXPIRE that fails or is skipped would leave an
            // abandoned topic lingering with no further write to self-heal it.
            const streamWasGone = await this.#writeClient.eval(RECREATE_GROUP_SCRIPT, {
              keys: [sub.streamKey],
              arguments: [sub.group, sub.lastId ?? sub.groupAnchor, String(this.#idleTtlFor(sub.topic))],
            });
            if (streamWasGone === 1) resetPosition(sub);
            this.#logger?.debug?.('redis-streams: recreated consumer group after NOGROUP', {
              topic: sub.topic,
              group: sub.group,
            });
          } catch (recreateErr) {
            this.#logger?.debug?.('redis-streams: consumer group re-create failed', {
              topic: sub.topic,
              err: errorText(recreateErr),
            });
          }
        } else {
          this.#logger?.debug?.('redis-streams: xReadGroup failed', {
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
   * really been handed out.
   *
   * `deliveryAttempt` is one count kept in two places. Redis counts
   * deliveries per stream entry, but a nack doesn't keep the entry: it
   * republishes the message as a new entry carrying `deliveryAttempt + 1`,
   * and the new entry's Redis counter starts over. So the payload carries the
   * deliveries of every earlier entry of the message, the Redis counter
   * carries the deliveries of this one, and their sum is the total. Without
   * the Redis part, a consumer that dies mid-handler (it never nacks) leaves
   * the next consumer the same attempt number, and a message that kills every
   * consumer it reaches never runs out of attempts. For example:
   *
   *   A reads entry 1 (payload 1, no prior deliveries)  -> attempt 1, A dies
   *   B takes entry 1 over (payload 1, 1 prior)         -> attempt 2, B nacks
   *   the nack writes entry 2 with payload 3
   *   C reads entry 2 (payload 3, no prior deliveries)  -> attempt 3
   *
   * Takeovers and nacks count toward the same limits on purpose (this
   * transport's `maxDeliveryAttempts`, and the budget of any handler that
   * checks `deliveryAttempt`): either way the message was handed out and
   * didn't finish. Separate budgets would let a message that alternates
   * between failing and crashing run longer, and the Redis counter can't tell
   * a crash the message caused from a deploy killing the process anyway.
   *
   * Keeping the count in one place would change behaviour elsewhere: a nack
   * that left the entry pending for the reclaim loop would make every retry
   * wait for a reclaim tick, and a takeover that republished the message
   * instead of claiming it would add a write and a read per takeover.
   */
  async #deliverMessage(
    sub: Subscription,
    streamId: string,
    fields: Record<string, string>,
    priorDeliveries = 0,
  ): Promise<void> {
    const event = this.#parseEvent(fields);
    if (!event) {
      this.#logger?.debug?.('redis-streams: malformed payload, dropping', {
        topic: sub.topic,
        streamId,
      });
      try {
        await this.#settle(sub, streamId);
      } catch (ackErr) {
        this.#logger?.debug?.('redis-streams: xAck after malformed payload failed', {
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
        // XDEL removes an entry for every group, so #settle deletes it only
        // on allowlisted topics and only once no other group still needs it.
        // MAXLEN trimming on publish bounds every other topic.
        await this.#settle(sub, streamId);
      } catch (err) {
        this.#logger?.debug?.('redis-streams: ack cleanup failed', {
          topic: sub.topic,
          err: err instanceof Error ? err.message : err,
        });
      } finally {
        // Clear the in-flight guard only AFTER Redis has settled the entry.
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
      if (attempt >= this.#maxDeliveryAttempts && !sub.uncappedEventTypes?.includes(event.type)) {
        try {
          if (await this.#settle(sub, streamId)) {
            this.#logger?.warn?.('redis-streams: dropping event after max delivery attempts', {
              topic: sub.topic,
              eventType: event.type,
              eventId: event.id,
              attempt,
              max: this.#maxDeliveryAttempts,
            });
          }
        } catch (err) {
          this.#logger?.debug?.('redis-streams: ack on dropped poison message failed', {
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
      // the TTL and acks the original, and only while this consumer holds it:
      // after a sibling's reclaim a late nack must neither add a second copy
      // nor ack the sibling's entry. If it fails, the original stays pending
      // so the reclaim loop (or another consumer) picks it up on a future tick.
      // `attempt` already includes takeovers of this entry (see
      // #deliverMessage), so the new entry's payload carries them even though
      // its Redis delivery counter starts over.
      const next: Event = {
        ...event,
        deliveryAttempt: attempt + 1,
      };
      try {
        await this.#settle(sub, streamId, JSON.stringify(next));
      } catch (err) {
        this.#logger?.warn?.('redis-streams: nack republish failed; leaving original pending for reclaim', {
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
    };

    // Timeout-driven nack, used by #expireInFlight. Like `nack` above, the
    // ownership check and the republish+xAck are one atomic Redis step: a
    // read-then-nack would let a sibling XCLAIM land in between, and we'd
    // republish a duplicate and xAck the sibling's entry out from under it.
    // Either way the local marker is settled afterwards so a late ack/nack
    // from the hung handler is a no-op.
    const expire = async () => {
      if (settled) return;
      settled = true;
      sub.settling.delete(streamId);
      const attempt = event.deliveryAttempt ?? 1;
      const drop = attempt >= this.#maxDeliveryAttempts && !sub.uncappedEventTypes?.includes(event.type);
      const payload = drop ? '' : JSON.stringify({ ...event, deliveryAttempt: attempt + 1 } satisfies Event);
      let owned: boolean;
      try {
        owned = await this.#settle(sub, streamId, payload);
      } catch (err) {
        this.#logger?.warn?.('redis-streams: timeout nack failed; leaving original pending for reclaim', {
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
      if (!owned) {
        this.#logger?.warn?.(
          'redis-streams: handler exceeded inFlightTimeoutMs but entry is no longer owned; disowning',
          { topic: sub.topic, group: sub.group, streamId },
        );
        return;
      }
      if (drop) {
        this.#logger?.warn?.('redis-streams: dropping event after max delivery attempts', {
          topic: sub.topic,
          eventType: event.type,
          eventId: event.id,
          attempt,
          max: this.#maxDeliveryAttempts,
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

    // The entry is settled in Redis once, after every member it was handed to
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
        this.#logger?.warn?.('redis-streams: dropping event after max delivery attempts', {
          topic: sub.topic,
          eventType: event.type,
          eventId: event.id,
          attempt,
          max: this.#maxDeliveryAttempts,
        });
        return;
      }
      const payload = JSON.stringify({ ...event, deliveryAttempt: attempt + 1 } satisfies Event);
      try {
        await this.#xaddEvent(sub.topic, sub.streamKey, payload, this.#idleTtlFor(sub.topic));
      } catch (err) {
        this.#logger?.warn?.('redis-streams: nack republish failed for replayed event', {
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
    for (const [cb, timers] of callbacks) {
      this.#invokeLocalCallback(topic, event, cb, timers);
    }
  }

  #invokeLocalCallback(
    topic: string,
    event: Event,
    cb: EventCallback,
    timers: Set<ReturnType<typeof setTimeout>>,
  ): void {
    // The set identifies this registration, so late settlements cannot revive
    // an unsubscribed callback, even when the same callback subscribes again.
    if (this.#closed || this.#localCallbacks.get(topic)?.get(cb) !== timers) return;
    let settled = false;
    const ack = async () => {
      settled = true;
    };
    const nack = async () => {
      if (settled) return;
      settled = true;
      if (this.#closed || this.#localCallbacks.get(topic)?.get(cb) !== timers) return;
      const attempt = event.deliveryAttempt ?? 1;
      const uncapped = this.#localRetryPolicies.get(timers)?.includes(event.type);
      if (attempt >= this.#maxDeliveryAttempts && !uncapped) {
        this.#logger?.warn?.('redis-streams: dropping local event after max delivery attempts', {
          topic,
          eventId: event.id,
          eventType: event.type,
          attempt,
          max: this.#maxDeliveryAttempts,
        });
        return;
      }
      const delay = this.#redeliveryDelay(attempt, !!uncapped);
      const timer = setTimeout(() => {
        timers.delete(timer);
        this.#invokeLocalCallback(topic, { ...event, deliveryAttempt: attempt + 1 }, cb, timers);
      }, delay);
      timers.add(timer);
    };
    try {
      const result: unknown = (cb as (event: Event, ack: () => Promise<void>, nack: () => Promise<void>) => unknown)(
        event,
        ack,
        nack,
      );
      if (result && typeof (result as { then?: unknown; catch?: unknown }).catch === 'function') {
        (result as Promise<unknown>).catch(err => {
          this.#logger?.debug?.('redis-streams: local subscriber rejected', {
            topic,
            err: err instanceof Error ? err.message : err,
          });
          void nack();
        });
      }
    } catch (err) {
      this.#logger?.debug?.('redis-streams: local subscriber threw', {
        topic,
        err: err instanceof Error ? err.message : err,
      });
      void nack();
    }
  }
}

interface FanoutMember {
  // Set while the member is resolving its starting point; live entries are
  // buffered here until then.
  joining?: { id: string; fields: Record<string, string> }[];
  // Entries at or before this id were already delivered to (or are before the
  // start of) this member, so the shared reader skips them for it.
  skipThrough?: string;
}

/**
 * A reader: one consumer, one connection. A grouped subscription has exactly
 * one member; a fan-out reader is shared by every fan-out subscriber to its
 * topic in this instance.
 */
interface Subscription {
  uncappedEventTypes?: readonly string[];
  members: Map<EventCallback, FanoutMember>;
  // Per in-flight entry: mark a member as settled-with-ack when it leaves
  // before settling, so the entry is not stranded.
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
  readClient: RedisClientType;
  // The reader connection's CLIENT ID, so stop can cancel its blocking read.
  // Undefined until captured and cleared on reconnect; either way stop falls
  // back to waiting out the block.
  readerClientId?: number;
  // Set on reconnect; the read loop re-captures the id before its next read.
  readerIdStale?: boolean;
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

/** The stream is gone: a new one can reuse old ids, so no earlier position holds for it. */
function resetPosition(sub: Subscription): void {
  sub.lastId = undefined;
  sub.groupAnchor = '0';
  for (const member of sub.members.values()) member.skipThrough = undefined;
}
