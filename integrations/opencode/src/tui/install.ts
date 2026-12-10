import type { Plugin } from '@opencode/plugin/tui';
import type { KeymapCommand } from '@opencode/plugin/tui/context';
import { lazy } from 'solid-js';
import { parseOptions } from '../config.js';
import { RECONNECTED, routeSession, sessionCallOptions, SLOTS } from '../host/tui-host.js';
import { attachUnavailable, pluginRpc, rpcError } from '../host/tui-rpc.js';
import { attachCheck, MEMORY_USAGE, parseMemoryArgs } from './command.js';
import type { MemoryCommand } from './command.js';
import { guarded, lazyNode } from './lazy.js';
import { activityToast, inertMessage, optionsProblem, shouldToast, TOAST_TITLE } from './notify.js';
import { createStatusSource } from './status-source.js';
import { parseThreshold, THRESHOLDS } from './thresholds.js';
import type { ThresholdKey } from './thresholds.js';

// Views import OpenTUI, so they load only when first drawn inside the TUI.
const Footer = lazy(() => import('./footer-view.js'));
const Sidebar = lazy(() => import('./sidebar-view.js'));
const SettingsDialog = lazy(() => import('./settings-view.js'));
const ObservationsDialog = lazy(() => import('./observations-view.js'));

const GROUP = 'Memory';

/**
 * Installs the footer indicator, the sidebar section, the toasts and the `/memory` commands.
 * Returns the cleanup the plugin's setup hands to the host.
 */
export function install(context: Plugin.Context): () => void {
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
      message: `Memory is off. Invalid plugin options: ${optionsProblem(error)}`,
      variant: 'error',
    });
  }

  const rpc = pluginRpc(context.client);
  const call = (sessionID?: string) => sessionCallOptions(context, sessionID);

  /** Whether an event of this session should interrupt the user with a toast. */
  const visible = (sessionID: string) => {
    const route = routeSession(context);
    return shouldToast(
      context.data.session.root(sessionID),
      route === undefined ? undefined : context.data.session.root(route),
      context.ui.tabs.list().map(tab => tab.sessionID),
    );
  };

  const source = createStatusSource(
    {
      fetch: sessionID => rpc['status.get']({ sessionID }, call(sessionID)),
      onStatus: handler => rpc.events.on('status.changed', event => handler(event.data.status)),
      onActivity: handler => rpc.events.on('activity', event => handler(event.data)),
      onReconnect: handler => context.data.on(RECONNECTED, () => handler()),
    },
    {
      activity(entry) {
        const toast = activityToast(entry);
        if (toast === undefined || !visible(entry.sessionID)) return;
        context.ui.toast.show({ ...toast, sessionID: entry.sessionID });
      },
      status(status) {
        const message = inertMessage(status);
        if (message === undefined || inertToasted) return;
        inertToasted = true;
        context.ui.toast.show({ title: TOAST_TITLE, message: `Memory is off. ${message}`, variant: 'error' });
      },
    },
  );

  const toast = (message: string, variant: 'info' | 'success' | 'warning' | 'error' = 'info') =>
    context.ui.toast.show({ title: TOAST_TITLE, message, variant });
  /** The session a command acts on; tells the user when there is none. */
  const sessionOrWarn = () => {
    const sessionID = routeSession(context);
    if (sessionID === undefined) toast('Open a session first.', 'warning');
    return sessionID;
  };
  const failure = (what: string, error: unknown) => {
    const detail = rpcError(error).message ?? (error instanceof Error ? error.message : undefined);
    toast(detail ? `${what}: ${detail}` : `${what}.`, 'error');
  };

  /** Opens the settings dialog over whatever is on screen. */
  const openSettings = (focus?: ThresholdKey) => {
    const sessionID = routeSession(context);
    context.ui.dialog.show(() =>
      guarded('The memory settings dialog', () =>
        lazyNode(SettingsDialog, {
          context,
          source,
          sessionID,
          ...(focus === undefined ? {} : { focus }),
          load: () => rpc['settings.get']({}, call(sessionID)),
          save: patch => rpc['settings.set'](patch, call(sessionID)),
          custom: (key, current) => void promptThreshold(key, current),
        }),
      ),
    );
  };

  /** Asks for a typed threshold, saves it, and reopens the dialog on that row. */
  const promptThreshold = async (key: ThresholdKey, current: number) => {
    const row = THRESHOLDS.find(item => item.key === key);
    const value = await context.ui.dialog.prompt({
      title: row?.title ?? 'Threshold',
      description: 'Tokens, such as 60k or 60000.',
      placeholder: '60k',
      value: String(current),
    });
    if (value !== undefined && value.trim() !== '') {
      const parsed = parseThreshold(key, value);
      if ('error' in parsed) toast(parsed.error, 'warning');
      else {
        try {
          await rpc['settings.set']({ [key]: parsed.value }, call(routeSession(context)));
        } catch (error) {
          failure('Could not save the setting', error);
        }
      }
    }
    openSettings(key);
  };

  /** `/memory view`. */
  const openObservations = () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    context.ui.dialog.show(() =>
      guarded('The memory observations dialog', () =>
        lazyNode(ObservationsDialog, {
          context,
          load: () => rpc['observations.get']({ sessionID }, call(sessionID)),
        }),
      ),
    );
    context.ui.dialog.set({ size: 'large' });
  };

  /** `/memory attach`. Progress shows in the footer through `status.attach`. */
  const attach = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    const check = attachCheck(source.current(sessionID));
    if (!check.start) {
      toast(check.notice);
      return;
    }
    toast('Attaching memory. Progress shows under the prompt.');
    try {
      await rpc.attach({ sessionID }, call(sessionID));
    } catch (error) {
      const reason = attachUnavailable(error);
      if (reason === undefined) failure('Could not attach memory', error);
      else toast(reason === '' ? 'Attaching is not available.' : `Attaching is not available: ${reason}`, 'warning');
    }
    await source.refresh(sessionID);
  };

  /** `/memory clear`, after confirmation. */
  const clear = async () => {
    const sessionID = sessionOrWarn();
    if (sessionID === undefined) return;
    const confirmed = await context.ui.dialog.confirm({
      title: 'Clear memory?',
      message: 'This deletes the observations of this session. The conversation stays as it is.',
      label: { confirm: 'Clear' },
    });
    if (!confirmed) return;
    try {
      await rpc.clear({ sessionID }, call(sessionID));
      toast('Memory cleared.', 'success');
    } catch (error) {
      failure('Could not clear memory', error);
    }
    await source.refresh(sessionID);
  };

  /** Runs a `/memory` subcommand; a failure ends in a toast, never in the host. */
  const run = (command: MemoryCommand) => {
    const work = async () => {
      if (command.kind === 'settings') return openSettings();
      if (command.kind === 'view') return openObservations();
      if (command.kind === 'attach') return attach();
      if (command.kind === 'clear') return clear();
      toast(`Unknown argument "${command.input}". ${MEMORY_USAGE}`, 'warning');
    };
    work().catch(error => {
      console.error('[mastra-om] /memory failed', error);
      toast('The memory command failed.', 'error');
    });
  };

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
  // Global, so the commands work from the palette, which pushes the dialog mode.
  context.keymap.layer(() => ({ mode: 'global', commands }));

  const unregisterFooter = context.ui.slot({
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
  });
  const unregisterSidebar = context.ui.slot({
    append: SLOTS.sidebar,
    render: input =>
      guarded('The memory sidebar section', () =>
        lazyNode(Sidebar, { context, source, sessionID: () => input.sessionID }),
      ),
  });

  return () => {
    unregisterFooter();
    unregisterSidebar();
    source.dispose();
  };
}
