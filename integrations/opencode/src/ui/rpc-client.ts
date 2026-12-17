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
}

// The host's one-shot CLI commands wait as long for a location's plugins (cli/src/services/plugin-startup.ts).
const LOAD_WAIT = 5_000;
const RETRY_WAIT = 250;

type Method = Exclude<keyof MastraOmClient, 'events'>;

/**
 * A cold location answers `rpc.unavailable` until its plugins load, instead of waiting
 * (core/src/rpc.ts), so a call that meets it is sent again for up to {@link LOAD_WAIT}.
 */
export function pluginRpc(client: RpcHost): MastraOmClient {
  const rpc = client.rpc(MastraOm);
  const retried = (name: Method) => async (input: never, options?: RpcCallOptions) => {
    const deadline = Date.now() + LOAD_WAIT;
    for (;;) {
      try {
        return await (rpc[name] as (input: never, options?: RpcCallOptions) => Promise<unknown>)(input, options);
      } catch (error) {
        if (rpcError(error).type !== 'rpc.unavailable' || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, RETRY_WAIT));
      }
    }
  };
  return Object.assign(
    { events: rpc.events },
    Object.fromEntries((Object.keys(MastraOm.methods) as Method[]).map(name => [name, retried(name)])),
  ) as unknown as MastraOmClient;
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
