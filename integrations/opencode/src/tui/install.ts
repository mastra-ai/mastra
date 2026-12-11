import type { Plugin } from '@opencode/plugin/tui';
import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { lazy } from 'solid-js';
import { parseOptions } from '../config.js';
import {
  GLOBAL_MODE,
  guarded,
  lazyNode,
  openRoots,
  RECONNECTED,
  routeSession,
  sessionCallOptions,
  showDialog,
  SLOTS,
} from '../host/tui-host.js';
import { pluginRpc, subscribeEvents } from '../host/tui-rpc.js';
import { createActions } from './actions.js';
import type { ToastVariant } from './actions.js';
import { parseMemoryArgs } from './command.js';
import type { MemoryCommand } from './command.js';
import { activityKey, activityToast, inertMessage, optionsProblem, recentKeys, shouldToast, TOAST_TITLE } from './notify.js';
import { createStatusSource } from './status-source.js';
import type { ThresholdKey } from './thresholds.js';

// Views import OpenTUI, so they load only when first drawn inside the TUI.
const Footer = lazy(() => import('./footer-view.js'));
const Sidebar = lazy(() => import('./sidebar-view.js'));
const SettingsDialog = lazy(() => import('./settings-view.js'));
const ObservationsDialog = lazy(() => import('./observations-view.js'));

const GROUP = 'Memory';

/**
 * Installs the footer indicator, the sidebar section, the toasts and the `/memory` commands.
 * Returns the cleanup the plugin's setup hands to the host. When any step throws, whatever was
 * already set up is undone before the error goes back to the caller.
 */
export function install(context: Plugin.Context): () => void {
  const cleanups: Array<() => void> = [];
  /** Runs every cleanup, newest first, so nothing outlives the plugin. */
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

/** Sets everything up, pushing each cleanup as soon as there is something to undo. */
function setUp(context: Plugin.Context, cleanups: Array<() => void>): void {
  // Set once a toast named an inert server part's problem, so it is not repeated per session.
  let inertToasted = false;
  try {
    parseOptions(context.options);
  } catch (error) {
    // The server part goes inert with the same options; saying so now works even before any
    // session asks for its status.
    inertToasted = true;
    context.ui.toast.show({
      title: TOAST_TITLE,
      message: `Memory is off. Invalid option ${optionsProblem(error)}`,
      variant: 'error',
    });
  }

  const rpc = pluginRpc(context.client);
  /** RPC options for a call about `sessionID`, sent to that session's location. */
  const call = (sessionID?: string) => sessionCallOptions(context, sessionID);
  /** A toast with the plugin's title. */
  const toast = (message: string, variant: ToastVariant) => context.ui.toast.show({ title: TOAST_TITLE, message, variant });
  // Every location that loaded the server part forwards the same event, so copies are dropped.
  const toasted = recentKeys(50);

  const source = createStatusSource(
    {
      fetch: sessionID => rpc['status.get']({ sessionID }, call(sessionID)),
      subscribe: handlers => subscribeEvents(rpc.events, handlers),
      onReconnect: handler => context.data.on(RECONNECTED, () => handler()),
    },
    {
      /** Toasts activations and failures of sessions on screen, once per entry. */
      activity(entry) {
        const text = activityToast(entry);
        if (text === undefined || !toasted.add(activityKey(entry))) return;
        const roots = openRoots(context);
        if (!shouldToast(context.data.session.root(entry.sessionID), roots.route, roots.tabs)) return;
        context.ui.toast.show({ ...text, sessionID: entry.sessionID });
      },
      /** Toasts an inert server part's message once per process. */
      status(status) {
        const message = inertMessage(status);
        if (message === undefined || inertToasted) return;
        inertToasted = true;
        toast(`Memory is off. ${message}`, 'error');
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

  /** Opens the settings dialog over whatever is on screen. */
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
        }),
      ),
    );
  };

  /** Opens `/memory view` for a session. */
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

  /** Runs a subcommand without handing a Promise to the keymap. */
  const run = (command: MemoryCommand) => void actions.run(command);

  const commands: KeymapCommand[] = [
    {
      id: 'mastra-om.settings',
      title: 'Memory settings',
      description: 'Memory status and thresholds. Also /memory view, attach and clear.',
      group: GROUP,
      palette: true,
      // Takes arguments, so `/memory view` reaches `run` with "view".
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
  // Removed by the host when the plugin deactivates, so it needs no cleanup entry.
  context.keymap.layer(() => ({ mode: GLOBAL_MODE, commands }));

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
      append: SLOTS.sidebar,
      render: input =>
        guarded('The memory sidebar section', () =>
          lazyNode(Sidebar, { context, source, sessionID: () => input.sessionID }),
        ),
    }),
  );
}
