import type { RpcCallOptions } from '@opencode/client';
import type { ServerRef } from '@opencode/plugin/gui';
import { MastraOm } from '../rpc.js';

// What the desktop part assumes about the OpenCode desktop app. Line numbers refer to the
// OpenCode repository at commit 3d9e6d9b8b (@opencode/plugin 2.5.1). No `node:*` import: the
// desktop window loads this.

/**
 * The type under which the server's event stream carries an RPC event of this plugin:
 * `rpc.<id>.<name>` (`eventType` in packages/client/src/promise/rpc.ts:150-152). The app's own
 * stream subscribes without a type filter (packages/client/src/solid/connection.ts:99) and hands
 * every event to `ServerRef.data.on` by its type (packages/app/src/runtime/server/client.tsx:33-37),
 * so the desktop part listens there instead of opening a second stream per server with
 * `client.rpc(...).events.on`. That choice also keeps the listeners across reconnects: a
 * subscription made with `events.on` ends when its stream drops and nothing restores it
 * (packages/client/src/promise/rpc.ts:131-142), while the app's emitter outlives every
 * reconnect of its stream (packages/app/src/runtime/server/client.tsx:99,135-137). A restarted
 * server gets a new `ServerRef.data`, which src/gui/status.ts follows with `createKeyed`. The
 * emitter calls each listener directly, so the desktop part wraps every listener in a try and a
 * throw never reaches the app.
 */
export function rpcEventType<Name extends keyof (typeof MastraOm)['events'] & string>(
  name: Name,
): `rpc.${(typeof MastraOm)['id']}.${Name}` {
  return `rpc.${MastraOm.id}.${name}`;
}

/**
 * The first event of every connection of the app's event stream, the first one and each
 * reconnect (packages/client/src/solid/connection.ts:108). Events published while the stream was
 * down are lost, so the status source fetches again when it arrives.
 */
export const RECONNECTED = 'server.connected';

/**
 * Call options that send an RPC to the location of a session's directory, which is where the
 * server part last served that session. `MountedSession.directory` is the session's workspace
 * directory (packages/plugin/src/gui/host-apis.ts:773-774), and a call's `location` takes a
 * directory (`LocationGetInput` in packages/client/src/promise/generated/types.ts:3917).
 */
export function sessionLocation(directory: string): RpcCallOptions {
  return { location: { directory } };
}

/**
 * Whether a server is the desktop app's own one, the server `ctx.client` reaches
 * (`BaseContext.client`, packages/plugin/src/gui/core.ts:340-350, and `ServerRef.builtin`,
 * packages/plugin/src/gui/host-apis.ts:28-29). A `SettingsPage` renders without a session or a
 * server, so the settings page can only reach this one.
 */
export function isAppServer(server: Pick<ServerRef, 'builtin'>): boolean {
  return server.builtin;
}

/**
 * The id of the plugin's settings page. The app uses it as the settings tab value, shared with
 * the app's own tabs and other plugins' pages without a prefix
 * (packages/app/src/runtime/plugin/settings-page-view.tsx:6), so it carries the plugin's id.
 */
export const SETTINGS_PAGE = 'mastra-om';
