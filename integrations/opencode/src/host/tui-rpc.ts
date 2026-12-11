import type { RpcCallOptions, RpcClient, RpcEventPayload } from '@opencode/client';
import { MastraOm } from '../rpc.js';
import type { RpcSessionActivity, RpcStatus } from '../rpc.js';

// How the TUI part reaches the server part's RPC and how its errors come back. Line numbers refer
// to the OpenCode repository at @opencode/plugin 2.5.1. The pattern comes from
// opencode-super-sessions (src/host/rpc.ts). No `node:*` import: the TUI bundle loads this.

export type MastraOmClient = RpcClient<typeof MastraOm>;

/** The parts of an OpenCode client {@link pluginRpc} uses; the TUI's `context.client` has them. */
export interface RpcHost {
  rpc(definition: typeof MastraOm): MastraOmClient;
  readonly plugin: {
    list(input?: { location?: RpcCallOptions['location'] }): Promise<{ readonly data: readonly unknown[] }>;
  };
}

/** Receivers for the two RPC events. */
export interface EventHandlers {
  status(status: RpcStatus): void;
  activity(entry: RpcSessionActivity): void;
}

/**
 * Subscribes to `status.changed` and `activity` and returns one function that ends both.
 *
 * A subscription lives only as long as the client's shared event stream: `events.on` runs one
 * `for await` over it (packages/client/src/promise/rpc.ts:131-142), and when the stream drops
 * every subscriber is finished (packages/client/src/shared-events.ts:55-65). The host reconnects
 * on a new stream (packages/client/src/solid/connection.ts:99) that old subscribers are not part
 * of. Callers must therefore subscribe again on every `server.connected`.
 *
 * The loops run here over `events.subscribe` instead of through `events.on`, whose loop logs every
 * end of the stream as an error (rpc.ts:138-140), once per reconnect. A stream that ends, with or
 * without an error, is the disconnect the reconnect recovers from, so it is not logged; an aborted
 * subscription ends without an error (rpc.ts:62-83). Handlers
 * must not throw: a throw ends the loop like a dropped stream.
 */
export function subscribeEvents(events: MastraOmClient['events'], handlers: EventHandlers): () => void {
  const controller = new AbortController();
  /** Feeds one event's payloads to its handler until the stream ends or the caller stops. */
  const follow = async <Name extends 'status.changed' | 'activity'>(
    name: Name,
    handle: (event: RpcEventPayload<typeof MastraOm, Name>) => void,
  ) => {
    try {
      for await (const event of events.subscribe(name, { signal: controller.signal })) handle(event);
    } catch {
      // The stream dropped; `server.connected` follows and the caller subscribes again.
    }
  };
  void follow('status.changed', event => handlers.status(event.data.status));
  void follow('activity', event => handlers.activity(event.data));
  return () => controller.abort();
}

// How long a call waits for a cold location to load its plugins, and how often it looks. The
// host's one-shot CLI commands wait the same way (packages/cli/src/services/plugin-startup.ts).
const LOAD_WAIT = 5_000;
const LOAD_POLL = 25;

// Locations whose plugins have loaded, per client, keyed by directory ('' for the default one).
// Module state shared by every caller is safe here: entries are keyed by the client object, so two
// TUIs or a test's fake client never see each other's entries, and an entry is removed as soon as
// a call answers that the server part is missing, so a stale "loaded" never outlives the location.
const loaded = new WeakMap<RpcHost, Map<string, Promise<void>>>();

/**
 * The plugin's RPC client, whose calls first wait for their location to load its plugins. The
 * host answers a call on a location with no registered handler with `rpc.unavailable` instead of
 * waiting (packages/core/src/rpc.ts:108-112), and a location stays cold until something asks for
 * it, such as the footer of a session from another project. A location lists no plugins until
 * its first activation is done (packages/core/src/plugin.ts:50-52), so a non-empty list means the
 * server part, when installed there, has registered its handlers.
 */
export function pluginRpc(client: RpcHost): MastraOmClient {
  const rpc = client.rpc(MastraOm);
  return new Proxy(rpc, {
    /** Wraps every method; `events` passes through untouched. */
    get(target, name, receiver) {
      const method: unknown = Reflect.get(target, name, receiver);
      if (typeof method !== 'function' || name === 'events') return method;
      /** The method itself, called once the location's plugins have loaded. */
      return async (input: unknown, options?: RpcCallOptions) => {
        await pluginsLoaded(client, options?.location);
        try {
          return await method.call(target, input, options);
        } catch (error) {
          // The host drops idle locations, so one that loaded before may be cold again.
          if (serverMissing(error)) loaded.get(client)?.delete(options?.location?.directory ?? '');
          throw error;
        }
      };
    },
  });
}

/** Resolves once the location has loaded its plugins, or after {@link LOAD_WAIT} regardless. */
export function pluginsLoaded(client: RpcHost, location?: RpcCallOptions['location']): Promise<void> {
  const ready = loaded.get(client) ?? new Map<string, Promise<void>>();
  loaded.set(client, ready);
  const key = location?.directory ?? '';
  const known = ready.get(key);
  if (known !== undefined) return known;
  const waiting = waitForPlugins(client, location);
  ready.set(key, waiting);
  return waiting;
}

/** Polls the location's plugin list until it has entries, for at most {@link LOAD_WAIT}. */
async function waitForPlugins(client: RpcHost, location: RpcCallOptions['location']): Promise<void> {
  const deadline = Date.now() + LOAD_WAIT;
  while (Date.now() < deadline) {
    try {
      const plugins = await client.plugin.list(location === undefined ? {} : { location });
      if (plugins.data.length > 0) return;
    } catch {
      // A location that cannot list its plugins fails the call too, with its own error.
      return;
    }
    await new Promise(resolve => setTimeout(resolve, LOAD_POLL));
  }
}

/**
 * Whether a call failed because the location has no usable server part: `rpc.unavailable` when
 * nothing registered the id there (packages/core/src/rpc.ts:108-112), `rpc.method_not_found`
 * when an older server part lacks the method (packages/core/src/rpc.ts:113-114).
 */
export function serverMissing(error: unknown): boolean {
  const type = rpcError(error).type;
  return type === 'rpc.unavailable' || type === 'rpc.method_not_found';
}

/**
 * The `type`, `message` and `data` of a rejected RPC call. The promise client rejects with a plain
 * object built from the host's `RpcError` (packages/client/src/promise/rpc.ts:121); a typed
 * handler error keeps its declared name as `type`
 * (packages/core/src/rpc.ts:231-240). Fields the error lacks are left out, so a plain `Error`
 * yields only its message.
 */
export function rpcError(error: unknown): { type?: string; message?: string; data?: unknown } {
  if (typeof error !== 'object' || error === null) return {};
  const record: { type?: unknown; message?: unknown; data?: unknown } = error;
  return {
    ...(typeof record.type === 'string' ? { type: record.type } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...('data' in record ? { data: record.data } : {}),
  };
}

/**
 * The reason of the typed `unavailable` error that `attach`, `clear` and `settings.set` declare in
 * src/rpc.ts, an empty string when it carries none, or undefined for any other error.
 */
export function unavailableReason(error: unknown): string | undefined {
  const { type, data } = rpcError(error);
  if (type !== 'unavailable') return undefined;
  const reason = typeof data === 'object' && data !== null && 'reason' in data ? data.reason : undefined;
  return typeof reason === 'string' ? reason : '';
}
