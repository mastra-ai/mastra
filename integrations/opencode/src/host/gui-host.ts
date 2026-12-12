import type { RpcCallOptions } from '@opencode/client';
import type { ServerRef } from '@opencode/plugin/gui';
import { MastraOm } from '../rpc.js';

// Assumptions about the OpenCode desktop app. Paths refer to OpenCode at commit 3d9e6d9b8b
// (@opencode/plugin 2.5.1).

/**
 * `rpc.<id>.<name>` (packages/client/src/promise/rpc.ts:150-152). The app hands every event of its
 * stream to `ServerRef.data.on` by type, and that emitter outlives reconnects
 * (packages/app/src/runtime/server/client.tsx:33-37,99,135-137); `events.on` would not.
 */
export function rpcEventType<Name extends keyof (typeof MastraOm)['events'] & string>(
  name: Name,
): `rpc.${(typeof MastraOm)['id']}.${Name}` {
  return `rpc.${MastraOm.id}.${name}`;
}

/** The first event of every connection (packages/client/src/solid/connection.ts:108). */
export const RECONNECTED = 'server.connected';

/** The session's directory is its location (packages/plugin/src/gui/host-apis.ts:773-774). */
export function sessionLocation(directory: string): RpcCallOptions {
  return { location: { directory } };
}

/** The server `ctx.client` reaches (packages/plugin/src/gui/core.ts:340-350, host-apis.ts:28-29). */
export function isAppServer(server: Pick<ServerRef, 'builtin'>): boolean {
  return server.builtin;
}

/** Settings tab values have no plugin prefix (packages/app/src/runtime/plugin/settings-page-view.tsx:6). */
export const SETTINGS_PAGE = 'mastra-om';
