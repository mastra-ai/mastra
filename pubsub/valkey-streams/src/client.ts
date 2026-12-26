import { Batch, ConnectionError, Decoder, GlideClient, InfBoundary } from '@valkey/valkey-glide';
import type { GlideClientConfiguration, GlideString } from '@valkey/valkey-glide';

/** GLIDE renames the reply codes: `READONLY` arrives as `ReadOnly`, a plain `ERR` as `ResponseError`. */
const TRANSIENT_FAILOVER_REPLY =
  /^An error was signalled by the server: - (Moved|Ask|ReadOnly|TryAgain|ClusterDown|MasterDown|ResponseError: server closed connection)\b/;

/** A server replaying its dataset after a restart answers `LOADING`, which GLIDE reports as `BusyLoadingError`. */
export function isLoadingError(error: unknown): boolean {
  return error instanceof Error && (error.message.includes('BusyLoadingError') || error.message.startsWith('LOADING'));
}

/**
 * Whether a command failed for a reason that a later attempt can get past: the
 * server is still loading, a cluster or proxy is failing over (the write can land
 * once the new primary takes over), or the connection dropped. GLIDE reconnects on its
 * own but does not resend the command. Other server replies (wrong type, OOM,
 * auth) are not transient.
 *
 * A `TimeoutError` is not: the request was sent and no reply came within
 * `requestTimeout`, yet a busy server still runs it once it catches up.
 * Sending it again would append the event once per attempt.
 */
export function isTransientError(error: unknown): boolean {
  if (isLoadingError(error) || error instanceof ConnectionError) return true;
  return error instanceof Error && TRANSIENT_FAILOVER_REPLY.test(error.message);
}

export type ValkeyClientOptions = Omit<Partial<GlideClientConfiguration>, 'addresses'> & {
  url?: string;
  addresses?: GlideClientConfiguration['addresses'];
};

type StreamMessage = { id: string; message: Record<string, string> };
type StreamReply = { name: string; messages: StreamMessage[] };

const text = (value: unknown): string => (Buffer.isBuffer(value) ? value.toString() : String(value));
const messages = (value: unknown): StreamMessage[] =>
  ((value as unknown[] | null) ?? []).map(entry => {
    const [id, fields] = entry as [unknown, unknown[]];
    const message: Record<string, string> = {};
    for (let index = 0; index < fields.length; index += 2) message[text(fields[index])] = text(fields[index + 1]);
    return { id: text(id), message };
  });

const countArgs = (options: { COUNT?: number }): string[] =>
  options.COUNT === undefined ? [] : ['COUNT', String(options.COUNT)];
/** Decode an XRANGE/XREVRANGE reply (`[{ key: id, value: [[field, value], …] }]`). */
const records = (value: unknown): StreamMessage[] =>
  ((value as Array<{ key: unknown; value: unknown[][] | null }> | null) ?? []).map(entry => ({
    id: text(entry.key),
    message: Object.fromEntries((entry.value ?? []).map(([field, fieldValue]) => [text(field), text(fieldValue)])),
  }));

class ValkeyMulti {
  readonly #batch = new Batch(true);
  constructor(private readonly getClient: () => Promise<GlideClient>) {}
  xAdd(key: string, id: string, fields: Record<string, string>, options: { TRIM?: { threshold: number } } = {}) {
    const args: GlideString[] = ['XADD', key];
    if (options.TRIM) args.push('MAXLEN', '~', String(options.TRIM.threshold));
    args.push(id, ...Object.entries(fields).flat());
    this.#batch.customCommand(args);
    return this;
  }
  pExpire(key: string, ttl: number) {
    this.#batch.customCommand(['PEXPIRE', key, String(ttl)]);
    return this;
  }
  xGroupCreate(key: string, group: string, id: string, options: { MKSTREAM?: boolean } = {}) {
    this.#batch.xgroupCreate(key, group, id, { mkStream: options.MKSTREAM });
    return this;
  }
  /** `timeout` replaces the client's `requestTimeout` for this transaction. */
  async exec(options: { timeout?: number } = {}): Promise<unknown[]> {
    return (
      (await (await this.getClient()).exec(this.#batch, true, { decoder: Decoder.String, timeout: options.timeout })) ??
      []
    );
  }
}

export class ValkeyStreamsClient {
  #client?: Promise<GlideClient>;
  constructor(private readonly options: ValkeyClientOptions) {}
  get isOpen() {
    return this.#client !== undefined;
  }
  on(_event: 'error', _listener: (error: unknown) => void) {
    return this;
  }
  async connect() {
    await this.getClient();
  }
  async quit() {
    // Never connected, or the connect failed: there is nothing to close, and
    // getClient() would open a connection only to close it.
    if (!this.#client) return;
    (await this.#client).close();
  }
  multi() {
    return new ValkeyMulti(() => this.getClient());
  }
  async command(args: GlideString[]) {
    return (await this.getClient()).customCommand(args, { decoder: Decoder.String });
  }
  async xAdd(key: string, id: string, fields: Record<string, string>, options: { TRIM?: { threshold: number } } = {}) {
    const args: GlideString[] = ['XADD', key];
    if (options.TRIM) args.push('MAXLEN', '~', String(options.TRIM.threshold));
    args.push(id, ...Object.entries(fields).flat());
    return text(await this.command(args));
  }
  async pExpire(key: string, ttl: number) {
    return Number(await this.command(['PEXPIRE', key, String(ttl)]));
  }
  async xGroupCreate(key: string, group: string, id: string, options: { MKSTREAM?: boolean } = {}) {
    return (await this.getClient()).xgroupCreate(key, group, id, { mkStream: options.MKSTREAM });
  }
  async xGroupDestroy(key: string, group: string) {
    return Number(await this.command(['XGROUP', 'DESTROY', key, group]));
  }
  async xReadGroup(
    group: string,
    consumer: string,
    streams: Array<{ key: string; id: string }>,
    options: { COUNT?: number; BLOCK?: number } = {},
  ): Promise<StreamReply[] | null> {
    const result = await (
      await this.getClient()
    ).xreadgroup(group, consumer, Object.fromEntries(streams.map(stream => [stream.key, stream.id])), {
      count: options.COUNT,
      block: options.BLOCK,
      decoder: Decoder.String,
    });
    return (
      result?.map(stream => ({
        name: text(stream.key),
        messages: Object.entries(stream.value ?? {}).map(([id, fields]) => ({
          id,
          message: Object.fromEntries(fields?.map(([field, value]) => [text(field), text(value)]) ?? []),
        })),
      })) ?? null
    );
  }
  /**
   * XPENDING <key> <group> [IDLE ms] <start> + <count>. `afterId` makes the
   * range exclusive so callers can page past entries they've already seen.
   */
  async xPendingRange(key: string, group: string, count: number, options: { IDLE?: number; afterId?: string } = {}) {
    const result = await (
      await this.getClient()
    ).xpendingWithOptions(key, group, {
      start: options.afterId ? { value: options.afterId, isInclusive: false } : InfBoundary.NegativeInfinity,
      end: InfBoundary.PositiveInfinity,
      count,
      minIdleTime: options.IDLE,
    });
    return result.map(([id, consumer, millisecondsSinceLastDelivery, deliveriesCounter]) => ({
      id: text(id),
      consumer: text(consumer),
      millisecondsSinceLastDelivery,
      deliveriesCounter,
    }));
  }
  async xRange(key: string, start: string, end: string, options: { COUNT?: number } = {}) {
    return records(await this.command(['XRANGE', key, start, end, ...countArgs(options)]));
  }
  async xRevRange(key: string, end: string, start: string, options: { COUNT?: number } = {}) {
    return records(await this.command(['XREVRANGE', key, end, start, ...countArgs(options)]));
  }
  /** XINFO GROUPS <key>, one object per group keyed by field name. */
  async xInfoGroups(key: string): Promise<Array<Record<string, unknown>>> {
    const result = (await this.command(['XINFO', 'GROUPS', key])) as Array<Array<{ key: unknown; value: unknown }>>;
    return (result ?? []).map(group => Object.fromEntries(group.map(({ key, value }) => [text(key), value])));
  }
  async xAck(key: string, group: string, id: string) {
    return (await this.getClient()).xack(key, group, [id]);
  }
  async del(key: string) {
    return Number(await this.command(['DEL', key]));
  }
  async set(key: string, value: string, options: { NX?: boolean; PX?: number } = {}) {
    const args: GlideString[] = ['SET', key, value];
    if (options.NX) args.push('NX');
    if (options.PX) args.push('PX', String(options.PX));
    const result = await this.command(args);
    return result === null ? null : text(result);
  }
  async get(key: string) {
    const result = await this.command(['GET', key]);
    return result === null ? null : text(result);
  }
  /**
   * The script's reply as GLIDE decodes it: a number, a string, or nested
   * arrays of them. `timeoutMs` replaces the client's `requestTimeout` for
   * this call. GLIDE takes a timeout per batch, not per command, so the call
   * is then sent as a batch of one.
   */
  async eval(script: string, options: { keys: string[]; arguments: string[] }, timeoutMs?: number): Promise<unknown> {
    const args = ['EVAL', script, String(options.keys.length), ...options.keys, ...options.arguments];
    if (timeoutMs === undefined) return this.command(args);
    const batch = new Batch(false).customCommand(args);
    const replies = await (await this.getClient()).exec(batch, true, { decoder: Decoder.String, timeout: timeoutMs });
    return replies?.[0];
  }
  private getClient() {
    if (!this.#client) {
      const { url, ...configuration } = this.options;
      const parsed = url ? new URL(url) : undefined;
      const client = GlideClient.createClient({
        ...configuration,
        addresses: configuration.addresses ?? [
          { host: parsed?.hostname ?? 'localhost', port: Number(parsed?.port || 6379) },
        ],
        credentials:
          configuration.credentials ??
          (parsed?.password ? { username: parsed.username || 'default', password: parsed.password } : undefined),
        databaseId: configuration.databaseId ?? (parsed?.pathname ? Number(parsed.pathname.slice(1) || 0) : undefined),
        useTLS:
          configuration.useTLS ??
          (parsed ? parsed.protocol === 'rediss:' || parsed.protocol === 'valkeys:' : undefined),
        clientInfoTag: configuration.clientInfoTag ?? 'mastra',
      });
      this.#client = client;
      // A failed first connect must not be kept: every later command would get
      // the same rejection, and `isOpen` would stay true with no client behind it.
      client.catch(() => {
        if (this.#client === client) this.#client = undefined;
      });
    }
    return this.#client;
  }
}

export const createClient = (options: ValkeyClientOptions) => new ValkeyStreamsClient(options);
export type ValkeyClientType = ValkeyStreamsClient;
