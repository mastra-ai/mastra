import type { RpcCallOptions } from '@opencode/client';
import type { Plugin } from '@opencode/plugin/tui';
import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { createComponent, createMemo, createSignal, ErrorBoundary, lazy } from 'solid-js';
import type { JSX } from 'solid-js';
import { parseOptions } from '../config.js';
import * as texts from '../texts.js';
import { activityKey, recentKeys } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { pluginRpc, RECONNECTED, serverMissing } from '../ui/rpc-client.js';
import { createStatusSource, subscribeEvents } from '../ui/status-source.js';
import {
  activityToast,
  createActions,
  inertMessage,
  offToast,
  optionsToast,
  parseMemoryArgs,
  shouldToast,
} from './actions.js';
import type { MemoryCommand, ToastVariant } from './actions.js';
import type { Notice } from './views.js';

// Views import OpenTUI, so they load only when first drawn inside the TUI.
const Footer = lazy(() => import('./views.js').then(views => ({ default: views.Footer })));
const Sidebar = lazy(() => import('./views.js').then(views => ({ default: views.Sidebar })));
const NoticeLine = lazy(() => import('./views.js').then(views => ({ default: views.NoticeLine })));
const SettingsDialog = lazy(() => import('./settings-view.js'));
const ObservationsDialog = lazy(() => import('./observations-view.js'));

const GROUP = texts.MEMORY;

// The host runs a claim's `render` once with the input merged in reactively
// (tui/src/plugin/render.tsx); views read `input.sessionID` inside effects.
const SLOTS = {
  footer: 'prompt.footer.status',
  sidebar: 'sidebar.content',
  /** Above the prompt, in the session route since 2.2.5 at least. */
  composer: 'session.composer.top',
} as const;

/** Returns the plugin's cleanup. If a step throws, what was already set up is undone first. */
export function install(context: Plugin.Context): () => void {
  const cleanups: Array<() => void> = [];
  const cleanup = () => {
    for (const run of cleanups.splice(0).reverse()) {
      try {
        run();
      } catch (error) {
        console.error('[mastra-om] TUI cleanup failed', error);
      }
    }
  };
  try {
    setUp(context, cleanups);
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function setUp(context: Plugin.Context, cleanups: Array<() => void>): void {
  // One toast per process for an inert server part, not one per session.
  let inertToasted = false;
  try {
    parseOptions(context.options);
  } catch (error) {
    // The server part goes inert with the same options; toast before any session asks.
    inertToasted = true;
    context.ui.toast.show({ title: texts.MEMORY, message: optionsToast(error), variant: 'error' });
  }

  const rpc = pluginRpc(context.client);
  const call = (sessionID?: string) => sessionCallOptions(context, sessionID);
  const toast = (message: string, variant: ToastVariant) =>
    context.ui.toast.show({ title: texts.MEMORY, message, variant });
  // Every location that loaded the server part forwards the same event, so copies are dropped.
  const toasted = recentKeys(50);
  const [notice, setNotice] = createSignal<Notice>();

  const source = createStatusSource(
    {
      fetch: sessionID => rpc['status.get']({ sessionID }, call(sessionID)),
      missing: serverMissing,
      subscribe: handlers => subscribeEvents(rpc.events, handlers),
      onReconnect: handler => context.data.on(RECONNECTED, () => handler()),
    },
    {
      // Live events only: fetched history never reaches this hook, so nothing old shows as news.
      activity(entry) {
        if (!toasted.add(activityKey(entry))) return;
        if (entry.kind === 'activation' || entry.kind === 'reflection') setNotice({ entry, at: Date.now() });
        const text = activityToast(entry);
        if (text === undefined) return;
        const roots = openRoots(context);
        if (!shouldToast(context.data.session.root(entry.sessionID), roots.route, roots.tabs)) return;
        context.ui.toast.show({ ...text, sessionID: entry.sessionID });
      },
      status(status) {
        const message = inertMessage(status);
        if (message === undefined || inertToasted) return;
        inertToasted = true;
        toast(offToast(message), 'error');
      },
    },
  );
  cleanups.push(() => source.dispose());

  const actions = createActions(
    {
      session: () => routeSession(context),
      toast,
      confirm: options => context.ui.dialog.confirm(options),
      prompt: options => context.ui.dialog.prompt(options),
      openSettings: focus => openSettings(focus),
      openObservations: sessionID => openObservations(sessionID),
    },
    {
      attach: sessionID => rpc.attach({ sessionID }, call(sessionID)),
      detach: (scope, sessionID) =>
        rpc.detach({ scope, ...(sessionID === undefined ? {} : { sessionID }) }, call(sessionID)),
      clear: sessionID => rpc.clear({ sessionID }, call(sessionID)),
      saveSettings: (patch, sessionID) => rpc['settings.set'](patch, call(sessionID)),
    },
    source,
  );

  const openSettings = (focus?: ThresholdKey) => {
    const sessionID = routeSession(context);
    showDialog(context, () =>
      guarded('The memory settings dialog', () =>
        lazyNode(SettingsDialog, {
          context,
          source,
          sessionID,
          ...(focus === undefined ? {} : { focus }),
          load: () => rpc['settings.get']({}, call(sessionID)),
          save: patch => actions.saveSettings(patch, sessionID),
          custom: (key, current) => void actions.promptThreshold(key, current),
          failure: actions.failure,
          ...(sessionID === undefined ? {} : { view: () => openObservations(sessionID) }),
        }),
      ),
    );
  };

  const openObservations = (sessionID: string) =>
    showDialog(
      context,
      () =>
        guarded('The memory observations dialog', () =>
          lazyNode(ObservationsDialog, {
            context,
            load: () => rpc['observations.get']({ sessionID }, call(sessionID)),
          }),
        ),
      // The widest size the host offers (116 columns, less on a narrow terminal), centred for the full height.
      { size: 'xlarge', centered: true },
    );

  // The keymap treats a returned Promise as handled; run never returns one.
  const run = (command: MemoryCommand) => void actions.run(command);

  const commands: KeymapCommand[] = [
    {
      id: 'mastra-om.settings',
      ...texts.COMMANDS.settings,
      group: GROUP,
      palette: true,
      slash: { name: 'memory', aliases: ['om'], arguments: true },
      run: input => run(parseMemoryArgs(input)),
    },
    {
      id: 'mastra-om.view',
      ...texts.COMMANDS.view,
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'view' }),
    },
    {
      id: 'mastra-om.attach',
      ...texts.COMMANDS.attach,
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'attach' }),
    },
    {
      id: 'mastra-om.detach',
      ...texts.COMMANDS.detach,
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'detach', scope: 'session' }),
    },
    {
      id: 'mastra-om.clear',
      ...texts.COMMANDS.clear,
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'clear' }),
    },
  ];
  // The palette is a dialog, so base-mode commands miss it (tui/src/app.tsx, keymap.tsx). The host
  // removes the layer on deactivation.
  context.keymap.layer(() => ({ mode: 'global', commands }));

  cleanups.push(
    context.ui.slot({
      append: SLOTS.footer,
      render: input =>
        guarded('The memory footer', () =>
          lazyNode(Footer, {
            context,
            source,
            sessionID: () => input.sessionID,
            onOpen: () => run({ kind: 'settings' }),
          }),
        ),
    }),
  );
  cleanups.push(
    context.ui.slot({
      append: SLOTS.composer,
      render: input =>
        guarded('The memory notice', () => lazyNode(NoticeLine, { context, notice, sessionID: () => input.sessionID })),
    }),
  );
  cleanups.push(
    context.ui.slot({
      append: SLOTS.sidebar,
      render: input =>
        guarded('The memory sidebar section', () =>
          lazyNode(Sidebar, {
            context,
            source,
            sessionID: () => input.sessionID,
          }),
        ),
    }),
  );
}

/** Sends a call to the session's own location; falls back for sessions not synced yet. */
function sessionCallOptions(context: Plugin.Context, sessionID: string | undefined): RpcCallOptions {
  const location =
    (sessionID === undefined ? undefined : context.data.session.get(sessionID)?.location) ??
    context.location ??
    context.data.location.default();
  return { location: { directory: location.directory } };
}

function routeSession(context: Plugin.Context): string | undefined {
  const route = context.ui.router.current();
  return route.type === 'session' ? route.sessionID : undefined;
}

/** Tabs hold root sessions only (tui/src/context/session-tabs.tsx). */
function openRoots(context: Plugin.Context): { route?: string; tabs: string[] } {
  const route = routeSession(context);
  const tabs = context.ui.tabs.list().map(tab => tab.sessionID);
  return route === undefined ? { tabs } : { route: context.data.session.root(route), tabs };
}

/** `dialog.show` resets the size to medium, so it is set after (tui/src/ui/dialog.tsx). */
function showDialog(
  context: Plugin.Context,
  render: () => JSX.Element,
  options?: Parameters<Plugin.Context['ui']['dialog']['set']>[0],
): void {
  context.ui.dialog.show(render);
  if (options !== undefined) context.ui.dialog.set(options);
}

/** Draws nothing on failure instead of the host's crash toast (tui/src/plugin/api.tsx). */
function guarded(label: string, render: () => JSX.Element): JSX.Element {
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

/** Hides Solid's '' placeholder while loading: host boxes reject bare text (tui/src/plugin/api.tsx). */
function lazyNode<Props extends object>(component: (props: Props) => JSX.Element, props: Props): JSX.Element {
  const view = createComponent(component, props);
  const node = createMemo(() => {
    const current = typeof view === 'function' ? view() : view;
    return current === '' ? undefined : current;
  });
  return node;
}
