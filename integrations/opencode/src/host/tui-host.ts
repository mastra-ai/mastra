import type { RpcCallOptions } from '@opencode/client';
import type { Plugin } from '@opencode/plugin/tui';
import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { createComponent, createMemo, ErrorBoundary } from 'solid-js';
import type { JSX } from 'solid-js';

// What the TUI part assumes about the host TUI: where it may draw, which keymap names and modes it
// reuses, how dialogs, toasts and slash commands behave. Slot paths are documented in
// packages/plugin/src/tui/context.ts:196-207; the rest are host internals. Line numbers refer to
// the OpenCode repository at @opencode/plugin 2.5.1. No OpenTUI and no
// `node:*` import here; only install.ts and the lazily loaded views import this module.

/**
 * Slots the plugin appends to. The host runs a claim's `render` once, as a component, and passes
 * the slot input merged in reactively (packages/tui/src/plugin/render.tsx:86-92), so a view reads
 * `input.sessionID` inside its own effects to follow a session switch.
 */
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
 * The mode for a layer active in every mode (packages/tui/src/context/keymap.tsx:237). The
 * command palette is a host dialog (packages/tui/src/app.tsx:790), so it pushes
 * {@link DIALOG_MODE}; a layer in the default base mode would not reach it.
 */
export const GLOBAL_MODE = 'global';

/**
 * Registers commands in every mode. The host removes the layer when the plugin deactivates
 * (packages/tui/src/plugin/api.tsx:171-176,210-221), so it needs no cleanup of its own.
 */
export function globalLayer(context: Plugin.Context, commands: readonly KeymapCommand[]): void {
  context.keymap.layer(() => ({ mode: GLOBAL_MODE, commands }));
}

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
 * Side padding of host dialogs in cells (packages/tui/src/ui/dialog.tsx:27). The plugin's dialogs
 * copy the host's select dialog layout (packages/tui/src/ui/dialog-select.tsx:880-934): a bold
 * title with `esc`, accent group headers on `hue.accent[200]`, the selected row on
 * `background.action.primary.focused`, and values right-aligned.
 */
export const DIALOG_INSET = 3;

/**
 * The event the host's event stream opens with, on the first connection and on every reconnect
 * (packages/tui/src/context/session-terminals.tsx:66). Events published while disconnected are
 * lost, so the status is fetched again on it, as the built-in goal status does
 * (packages/tui/src/feature-plugins/prompt/goal.tsx:39-44).
 */
export const RECONNECTED = 'server.connected';

/**
 * What a slash command declared with `arguments: true` receives: the raw text after the command
 * name and its first space, or an empty string when there is none
 * (packages/tui/src/component/prompt/index.tsx:203-213,1311-1313, parse in
 * packages/tui/src/prompt/parse.ts:18-26). The palette and keybinds call `run` with nothing.
 */
export type SlashInput = string | undefined;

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

/**
 * The root of the session on screen and of every open tab. `data.session.root` maps a subagent
 * session to its top-level session, and tabs only ever hold root sessions
 * (packages/tui/src/context/session-tabs.tsx:118-139); the host's own toasts compare roots the
 * same way (packages/tui/src/plugin/api.tsx:146-148).
 */
export function openRoots(context: Plugin.Context): { route?: string; tabs: string[] } {
  const route = routeSession(context);
  const tabs = context.ui.tabs.list().map(tab => tab.sessionID);
  return route === undefined ? { tabs } : { route: context.data.session.root(route), tabs };
}

/**
 * Shows a dialog at a size. `dialog.show` replaces the stack and resets the size to medium
 * (packages/tui/src/ui/dialog.tsx:506-515, through packages/tui/src/plugin/api.tsx:364-370), so
 * the size is set after the show.
 */
export function showDialog(
  context: Plugin.Context,
  render: () => JSX.Element,
  size?: 'medium' | 'large' | 'xlarge',
): void {
  context.ui.dialog.show(render);
  if (size !== undefined) context.ui.dialog.set({ size });
}

/**
 * Renders `render` inside an error boundary that shows nothing on failure. Without it a failing
 * view reaches the host's plugin boundary, which toasts a crash in the middle of the user's
 * session (packages/tui/src/plugin/api.tsx:462-480, around slots in
 * packages/tui/src/plugin/render.tsx:90-92).
 */
export function guarded(label: string, render: () => JSX.Element): JSX.Element {
  return createComponent(ErrorBoundary, {
    /** Logs the failure and draws nothing in place of the view. */
    fallback: (error: unknown) => {
      console.error(`[mastra-om] ${label} failed`, error);
      return undefined;
    },
    /**
     * A getter, so the render runs inside the boundary's own computation; a value computed here
     * would throw before the boundary exists.
     */
    get children() {
      return render();
    },
  });
}

/**
 * Renders a lazily loaded component, hiding Solid's empty-string placeholder while it loads:
 * OpenTUI boxes reject bare text nodes, and slot contents land inside host boxes.
 */
export function lazyNode<Props extends object>(
  component: (props: Props) => JSX.Element,
  props: Props,
): JSX.Element {
  const view = createComponent(component, props);
  const node = createMemo(() => {
    const current = typeof view === 'function' ? view() : view;
    return current === '' ? undefined : current;
  });
  return node;
}
