import type { Plugin } from '@opencode/plugin/tui';
import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { createSignal, lazy } from 'solid-js';
import { parseOptions } from '../config.js';
import { pluginRpc } from '../host/rpc-client.js';
import {
  globalLayer,
  guarded,
  lazyNode,
  openRoots,
  RECONNECTED,
  routeSession,
  sessionCallOptions,
  showDialog,
  SLOTS,
} from '../host/tui-host.js';
import { subscribeEvents } from '../host/tui-rpc.js';
import { activityKey, recentKeys } from '../ui/format.js';
import type { ThresholdKey } from '../ui/format.js';
import { createActions } from './actions.js';
import type { ToastVariant } from './actions.js';
import { parseMemoryArgs } from './command.js';
import type { MemoryCommand } from './command.js';
import { activityToast, inertMessage, offToast, optionsToast, shouldToast, TOAST_TITLE } from './notify.js';
import type { Notice } from './props.js';
import { createStatusSource } from './status-source.js';

// Views import OpenTUI, so they load only when first drawn inside the TUI.
const Footer = lazy(() => import('./footer-view.js'));
const Sidebar = lazy(() => import('./sidebar-view.js'));
const NoticeLine = lazy(() => import('./notice-view.js'));
const SettingsDialog = lazy(() => import('./settings-view.js'));
const ObservationsDialog = lazy(() => import('./observations-view.js'));

const GROUP = 'Memory';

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
    context.ui.toast.show({ title: TOAST_TITLE, message: optionsToast(error), variant: 'error' });
  }

  const rpc = pluginRpc(context.client);
  const call = (sessionID?: string) => sessionCallOptions(context, sessionID);
  const toast = (message: string, variant: ToastVariant) =>
    context.ui.toast.show({ title: TOAST_TITLE, message, variant });
  // Every location that loaded the server part forwards the same event, so copies are dropped.
  const toasted = recentKeys(50);
  const [notice, setNotice] = createSignal<Notice>();

  const source = createStatusSource(
    {
      fetch: sessionID => rpc['status.get']({ sessionID }, call(sessionID)),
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
      'large',
    );

  // The keymap treats a returned Promise as handled; run never returns one.
  const run = (command: MemoryCommand) => void actions.run(command);

  const commands: KeymapCommand[] = [
    {
      id: 'mastra-om.settings',
      title: 'Memory settings',
      description: 'Memory status and thresholds. Also /memory view, attach and clear.',
      group: GROUP,
      palette: true,
      slash: { name: 'memory', aliases: ['om'], arguments: true },
      run: input => run(parseMemoryArgs(input)),
    },
    {
      id: 'mastra-om.view',
      title: 'View memory observations',
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'view' }),
    },
    {
      id: 'mastra-om.attach',
      title: 'Attach memory to this session',
      description: "Observe this session's earlier history in batches.",
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'attach' }),
    },
    {
      id: 'mastra-om.clear',
      title: 'Clear memory of this session',
      group: GROUP,
      palette: true,
      run: () => run({ kind: 'clear' }),
    },
  ];
  globalLayer(context, commands);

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
