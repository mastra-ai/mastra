import type { RpcCallOptions } from '@opencode/client';
import type { Plugin } from '@opencode/plugin/tui';
import { MastraOm } from '../rpc.js';
import { retryCold } from '../ui/rpc-client.js';
import type { MastraOmClient } from '../ui/rpc-client.js';

/**
 * The first event of every (re)connection; events published while disconnected are lost
 * (client/src/solid/connection.ts).
 */
export const RECONNECTED = 'server.connected';

type Method = Exclude<keyof MastraOmClient, 'events'>;

/** The plugin's RPC over the TUI's client, waiting for a cold location. */
export function pluginRpc(client: Plugin.Context['client']): MastraOmClient {
  const rpc = client.rpc(MastraOm);
  const retried = (name: Method) => (input: never, options?: RpcCallOptions) =>
    retryCold<unknown>(() => rpc[name](input, options));
  return Object.assign(
    { events: rpc.events },
    Object.fromEntries((Object.keys(MastraOm.methods) as Method[]).map(name => [name, retried(name)])),
  ) as unknown as MastraOmClient;
}
