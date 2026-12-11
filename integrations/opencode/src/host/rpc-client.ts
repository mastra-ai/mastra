import type { RpcCallOptions, RpcClient } from '@opencode/client';
import { MastraOm } from '../rpc.js';

// How the TUI and desktop parts reach the server part's RPC and how its errors come back. Line
// numbers refer to the OpenCode repository at commit 3d9e6d9b8b (@opencode/plugin 2.5.1). The
// pattern comes from opencode-super-sessions (src/host/rpc.ts). Both bundles load this file, so
// it imports only `../rpc.js` and types from `@opencode/client`: no OpenTUI, Solid or `node:*`.
// How each part listens to events stays in its own host file (tui-rpc.ts, gui-host.ts).

export type MastraOmClient = RpcClient<typeof MastraOm>;

/**
 * The parts of an OpenCode client {@link pluginRpc} uses; the TUI's `context.client` and the
 * desktop's `ServerRef.client` have them.
 */
export interface RpcHost {
  rpc(definition: typeof MastraOm): MastraOmClient;
  readonly plugin: {
    list(input?: { location?: RpcCallOptions['location'] }): Promise<{ readonly data: readonly unknown[] }>;
  };
}

// How long a call waits for a cold location to load its plugins, and how often it looks. The
// host's one-shot CLI commands wait the same way (packages/cli/src/services/plugin-startup.ts).
const LOAD_WAIT = 5_000;
const LOAD_POLL = 25;

/**
 * How long a location that listed no plugins for the whole {@link LOAD_WAIT} and then answered
 * that the server part is missing is called without waiting again. Such a location runs no
 * plugin at all, and every status refresh and reconnect would otherwise poll it for five seconds.
 */
const MISSING_FOR = 5 * 60_000;

/** One location's wait: whether its plugin list filled up, and when a call found the part missing. */
interface Wait {
  /** True once the list had entries or could not be read; false after the full wait without any. */
  readonly listed: Promise<boolean>;
  /** Set when a call after a full wait answered that the server part is missing. */
  missingAt?: number;
}

// Waits per client, keyed by directory ('' for the default location). Module state shared by
// every caller is safe here: entries are keyed by the client object, so two TUIs, two windows, a
// restarted server (which gets a new client) or a test's fake client never see each other's
// entries, and an entry is dropped as soon as a call shows it is stale.
const waits = new WeakMap<RpcHost, Map<string, Wait>>();

/**
 * The plugin's RPC client, whose calls first wait for their location to load its plugins. The
 * host answers a call on a location with no registered handler with `rpc.unavailable` instead of
 * waiting (packages/core/src/rpc.ts:108-112), and a location stays cold until something asks for
 * it, such as the footer or the pill of a session in another project. A location lists no plugins until its
 * first activation is done (packages/core/src/plugin.ts:50-52), so a non-empty list means the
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
        const wait = waitFor(client, options?.location);
        await wait.listed;
        try {
          const result: unknown = await method.call(target, input, options);
          answered(client, options?.location);
          return result;
        } catch (error) {
          if (serverMissing(error)) await missing(client, options?.location, wait);
          throw error;
        }
      };
    },
  });
}

/**
 * Records a call that found the server part missing. After a full wait with an empty plugin list
 * the location keeps its wait for {@link MISSING_FOR}; otherwise the wait is dropped, because the
 * host drops idle locations and one that loaded before may be cold again.
 */
async function missing(client: RpcHost, location: RpcCallOptions['location'], wait: Wait): Promise<void> {
  const known = waits.get(client);
  const key = location?.directory ?? '';
  if (known?.get(key) !== wait) return;
  if (await wait.listed) known.delete(key);
  else wait.missingAt ??= Date.now();
}

/**
 * Records that the location's server part answered, through a call or an event of one of its
 * sessions, and drops a missing mark there. A plugin added to the project's config while OpenCode
 * runs is then found by the next call, and if the location later goes cold again, a call waits
 * for it to load instead of failing at once on a mark from before.
 */
export function answered(client: RpcHost, location: RpcCallOptions['location']): void {
  const known = waits.get(client);
  const key = location?.directory ?? '';
  // Replaced rather than edited: a wait whose list stayed empty would mark the location again on
  // the next missing answer, and this one counts as loaded.
  if (known?.has(key)) known.set(key, { listed: Promise.resolve(true) });
}

/** The location's current wait, started on first use and again once a missing mark expires. */
function waitFor(client: RpcHost, location: RpcCallOptions['location']): Wait {
  const known = waits.get(client) ?? new Map<string, Wait>();
  waits.set(client, known);
  const key = location?.directory ?? '';
  const current = known.get(key);
  if (current !== undefined && (current.missingAt === undefined || Date.now() - current.missingAt < MISSING_FOR)) {
    return current;
  }
  const wait: Wait = { listed: waitForPlugins(client, location) };
  known.set(key, wait);
  return wait;
}

/**
 * Polls the location's plugin list until it has entries, for at most {@link LOAD_WAIT}. Resolves
 * false only when the list stayed empty the whole time.
 */
async function waitForPlugins(client: RpcHost, location: RpcCallOptions['location']): Promise<boolean> {
  const deadline = Date.now() + LOAD_WAIT;
  while (Date.now() < deadline) {
    try {
      const plugins = await client.plugin.list(location === undefined ? {} : { location });
      if (plugins.data.length > 0) return true;
    } catch {
      // A location that cannot list its plugins fails the call too, with its own error.
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, LOAD_POLL));
  }
  return false;
}

/**
 * Whether a call failed because the location has no usable server part: `rpc.unavailable` when
 * nothing registered the id there (packages/core/src/rpc.ts:108-112), as on a remote server the
 * desktop app connects to without this plugin, and `rpc.method_not_found` when an older server
 * part lacks the method (packages/core/src/rpc.ts:113-114).
 */
export function serverMissing(error: unknown): boolean {
  const type = rpcError(error).type;
  return type === 'rpc.unavailable' || type === 'rpc.method_not_found';
}

/**
 * The `type`, `message` and `data` of a rejected RPC call. The promise client rejects with a plain
 * object built from the host's `RpcError` (packages/client/src/promise/rpc.ts:121); a typed
 * handler error keeps its declared name as `type` (packages/core/src/rpc.ts:231-240). Fields the
 * error lacks are left out, so a plain `Error` yields only its message.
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
 * src/rpc.ts, an empty string when it carries none, or undefined for any other error. The server
 * part answers it while it runs inert, such as with invalid options or a database that did not
 * open.
 */
export function unavailableReason(error: unknown): string | undefined {
  const { type, data } = rpcError(error);
  if (type !== 'unavailable') return undefined;
  const reason = typeof data === 'object' && data !== null && 'reason' in data ? data.reason : undefined;
  return typeof reason === 'string' ? reason : '';
}
