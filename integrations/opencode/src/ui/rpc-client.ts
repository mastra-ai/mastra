import type { RpcCallOptions, RpcClient } from '@opencode/client';
import { MastraOm } from '../rpc.js';

// The RPC client both UI bundles share: imports only `../rpc.js` and types.

export type MastraOmClient = RpcClient<typeof MastraOm>;

/**
 * The first event of every (re)connection; events published while disconnected are lost
 * (client/src/solid/connection.ts).
 */
export const RECONNECTED = 'server.connected';

export interface RpcHost {
  rpc(definition: typeof MastraOm): MastraOmClient;
  readonly plugin: {
    list(input?: { location?: RpcCallOptions['location'] }): Promise<{ readonly data: readonly unknown[] }>;
  };
}

// The host's one-shot CLI commands wait as long (cli/src/services/plugin-startup.ts).
const LOAD_WAIT = 5_000;
const LOAD_POLL = 25;

// Per client and directory: whether the plugin list filled up. Keyed by client, so windows, TUIs
// and restarted servers never share entries.
const waits = new WeakMap<RpcHost, Map<string, Promise<boolean>>>();

/**
 * Calls first wait for the location's plugins: a cold location answers `rpc.unavailable` instead
 * of waiting (core/src/rpc.ts), and lists no plugins until loaded (core/src/plugin.ts). A location whose list stayed empty is not polled again
 * until a call there succeeds.
 */
export function pluginRpc(client: RpcHost): MastraOmClient {
  const rpc = client.rpc(MastraOm);
  return new Proxy(rpc, {
    get(target, name, receiver) {
      const method: unknown = Reflect.get(target, name, receiver);
      if (typeof method !== 'function' || name === 'events') return method;
      return async (input: unknown, options?: RpcCallOptions) => {
        const known = waits.get(client) ?? new Map<string, Promise<boolean>>();
        waits.set(client, known);
        const key = options?.location?.directory ?? '';
        let wait = known.get(key);
        if (wait === undefined) {
          wait = waitForPlugins(client, options?.location);
          known.set(key, wait);
        }
        try {
          await wait;
          const result: unknown = await method.call(target, input, options);
          answered(client, options?.location);
          return result;
        } catch (error) {
          // The host drops idle locations, so one that loaded before may be cold again.
          if (serverMissing(error) && known.get(key) === wait && (await wait)) known.delete(key);
          throw error;
        }
      };
    },
  });
}

/** The location's server part answered, by a call or an event; the next cold start is waited for. */
export function answered(client: RpcHost, location: RpcCallOptions['location']): void {
  const known = waits.get(client);
  const key = location?.directory ?? '';
  if (known?.has(key)) known.set(key, Promise.resolve(true));
}

/** False only when the list stayed empty for the whole wait. */
async function waitForPlugins(client: RpcHost, location: RpcCallOptions['location']): Promise<boolean> {
  const deadline = Date.now() + LOAD_WAIT;
  while (Date.now() < deadline) {
    try {
      const plugins = await client.plugin.list(location === undefined ? {} : { location });
      if (plugins.data.length > 0) return true;
    } catch {
      // The call fails too, with its own error.
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, LOAD_POLL));
  }
  return false;
}

/**
 * `rpc.unavailable`: nothing registered the id; `rpc.method_not_found`: an older server part lacks
 * the method (core/src/rpc.ts).
 */
export function serverMissing(error: unknown): boolean {
  const type = rpcError(error).type;
  return type === 'rpc.unavailable' || type === 'rpc.method_not_found';
}

/** The promise client rejects with a plain object (client/src/promise/rpc.ts). */
export function rpcError(error: unknown): { type?: string; message?: string; data?: unknown } {
  if (typeof error !== 'object' || error === null) return {};
  const record: { type?: unknown; message?: unknown; data?: unknown } = error;
  return {
    ...(typeof record.type === 'string' ? { type: record.type } : {}),
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...('data' in record ? { data: record.data } : {}),
  };
}

/** The reason of the typed `unavailable` error, `''` without one, undefined for other errors. */
export function unavailableReason(error: unknown): string | undefined {
  const { type, data } = rpcError(error);
  if (type !== 'unavailable') return undefined;
  const reason = typeof data === 'object' && data !== null && 'reason' in data ? data.reason : undefined;
  return typeof reason === 'string' ? reason : '';
}
