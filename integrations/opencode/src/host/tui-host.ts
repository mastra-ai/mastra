import type { RpcCallOptions } from '@opencode/client';
import type { Plugin } from '@opencode/plugin/tui';

// Where the host TUI lets the plugin draw and which keymap names it reuses. Slot paths are
// documented in packages/plugin/src/tui/context.ts:196-207; mode and command ids are host
// internals. Line numbers refer to the OpenCode repository at @opencode/plugin 2.5.1
// (D:/dev/opencode-om-ref). No OpenTUI and no `node:*` import here.

/** Slots the plugin appends to. */
export const SLOTS = {
  /**
   * The row under the composer, after the host's own status box, with `{ sessionID? }` as input
   * (packages/tui/src/component/prompt/index.tsx:2103-2105). The built-in `/btw` indicator
   * appends here the same way (packages/tui/src/feature-plugins/prompt/btw.tsx:30-41).
   */
  footer: 'prompt.footer.status',
  /** The session sidebar, after the built-in sections (packages/tui/src/routes/session/sidebar.tsx:70). */
  sidebar: 'sidebar.content',
} as const;

/**
 * The keymap mode every host dialog pushes (packages/tui/src/ui/dialog.tsx:426). Layers created
 * inside a dialog use it so their keys only work while the dialog is open.
 */
export const DIALOG_MODE = 'modal';

/**
 * The host's select dialog command ids (packages/tui/src/ui/dialog-select.tsx:493-543). The
 * settings dialog registers the same ids, so the keys the user set for them apply there too.
 */
export const DIALOG_SELECT = {
  prev: 'dialog.select.prev',
  next: 'dialog.select.next',
  submit: 'dialog.select.submit',
} as const;

/**
 * The event the host's event stream opens with, on the first connection and on every reconnect
 * (packages/tui/src/context/session-terminals.tsx:66). Events published while disconnected are
 * lost, so the status is fetched again on it, as the built-in goal status does
 * (packages/tui/src/feature-plugins/prompt/goal.tsx:39-44).
 */
export const RECONNECTED = 'server.connected';

/**
 * RPC options that send a call to the session's own location. A session from another project is
 * served by that project's server part; the TUI's location is only a fallback for a session this
 * client has not synced yet. The goal status routes its calls the same way (goal.tsx:21-25).
 */
export function sessionCallOptions(context: Plugin.Context, sessionID: string | undefined): RpcCallOptions {
  const location =
    (sessionID === undefined ? undefined : context.data.session.get(sessionID)?.location) ??
    context.location ??
    context.data.location.default();
  return { location: { directory: location.directory } };
}

/** The session on screen, or undefined on the home screen and plugin pages. */
export function routeSession(context: Plugin.Context): string | undefined {
  const route = context.ui.router.current();
  return route.type === 'session' ? route.sessionID : undefined;
}
