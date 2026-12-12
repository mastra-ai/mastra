import type { RpcCallOptions } from '@opencode/client';
import type { Plugin } from '@opencode/plugin/tui';
import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { createComponent, createMemo, ErrorBoundary } from 'solid-js';
import type { JSX } from 'solid-js';

// Host TUI assumptions. Paths refer to the OpenCode repository at @opencode/plugin 2.5.1.

/**
 * The host runs a claim's `render` once with the input merged in reactively
 * (packages/tui/src/plugin/render.tsx:86-92); views read `input.sessionID` inside effects.
 */
export const SLOTS = {
  /** packages/tui/src/component/prompt/index.tsx:2103-2105 */
  footer: 'prompt.footer.status',
  /** packages/tui/src/routes/session/sidebar.tsx:70 */
  sidebar: 'sidebar.content',
  /** Above the prompt, in the session route since 2.2.5 at least (packages/tui/src/routes/session/index.tsx:1830). */
  composer: 'session.composer.top',
} as const;

/** The mode every host dialog pushes (packages/tui/src/ui/dialog.tsx:426). */
export const DIALOG_MODE = 'modal';

/** The palette is a dialog (packages/tui/src/app.tsx:790), so base-mode commands miss it (keymap.tsx:237). */
const GLOBAL_MODE = 'global';

/** The host removes the layer on deactivation (packages/tui/src/plugin/api.tsx:210-221). */
export function globalLayer(context: Plugin.Context, commands: readonly KeymapCommand[]): void {
  context.keymap.layer(() => ({ mode: GLOBAL_MODE, commands }));
}

/** The host's select dialog ids, so user keybinds apply (packages/tui/src/ui/dialog-select.tsx:493-543). */
export const DIALOG_SELECT = {
  prev: 'dialog.select.prev',
  next: 'dialog.select.next',
  submit: 'dialog.select.submit',
} as const;

/** packages/tui/src/ui/dialog.tsx:27 */
export const DIALOG_INSET = 3;

/** Sent on every (re)connect; events published meanwhile are lost (packages/tui/src/context/session-terminals.tsx:66). */
export const RECONNECTED = 'server.connected';

/** Raw text after the slash name, or undefined from the palette (packages/tui/src/component/prompt/index.tsx:203-213). */
export type SlashInput = string | undefined;

/** Sends a call to the session's own location; falls back for sessions not synced yet (goal.tsx:21-25). */
export function sessionCallOptions(context: Plugin.Context, sessionID: string | undefined): RpcCallOptions {
  const location =
    (sessionID === undefined ? undefined : context.data.session.get(sessionID)?.location) ??
    context.location ??
    context.data.location.default();
  return { location: { directory: location.directory } };
}

export function routeSession(context: Plugin.Context): string | undefined {
  const route = context.ui.router.current();
  return route.type === 'session' ? route.sessionID : undefined;
}

/** Tabs hold root sessions only (packages/tui/src/context/session-tabs.tsx:118-139). */
export function openRoots(context: Plugin.Context): { route?: string; tabs: string[] } {
  const route = routeSession(context);
  const tabs = context.ui.tabs.list().map(tab => tab.sessionID);
  return route === undefined ? { tabs } : { route: context.data.session.root(route), tabs };
}

/** `dialog.show` resets the size to medium, so it is set after (packages/tui/src/ui/dialog.tsx:506-515). */
export function showDialog(
  context: Plugin.Context,
  render: () => JSX.Element,
  size?: 'medium' | 'large' | 'xlarge',
): void {
  context.ui.dialog.show(render);
  if (size !== undefined) context.ui.dialog.set({ size });
}

/** Draws nothing on failure instead of the host's crash toast (packages/tui/src/plugin/api.tsx:462-480). */
export function guarded(label: string, render: () => JSX.Element): JSX.Element {
  return createComponent(ErrorBoundary, {
    fallback: (error: unknown) => {
      console.error(`[mastra-om] ${label} failed`, error);
      return undefined;
    },
    // A getter, so the render runs inside the boundary.
    get children() {
      return render();
    },
  });
}

/** Hides Solid's '' placeholder while loading: host boxes reject bare text (api.tsx:489-498). */
export function lazyNode<Props extends object>(component: (props: Props) => JSX.Element, props: Props): JSX.Element {
  const view = createComponent(component, props);
  const node = createMemo(() => {
    const current = typeof view === 'function' ? view() : view;
    return current === '' ? undefined : current;
  });
  return node;
}
