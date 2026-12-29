import type { RpcSessionActivity } from '../rpc.js';
import * as texts from '../texts.js';
import { activityKey, activityText, recentKeys } from '../ui/format.js';
import { createActions } from './actions.js';
import { plugin } from './host.js';
import { addPill } from './pill.js';
import { addSettings } from './settings.js';
import { createStore } from './store.js';

const TOAST_KEYS = 200;
/** Milliseconds. The app keeps an error toast until it is dismissed, whatever its `duration`. */
const FAILURE_SHOWN_FOR = 10_000;

// For sessions open in a tab; every location forwards the same event, so each entry toasts once.
function activityToasts({
  Sessions,
  Tabs,
  Toast,
}: WindowServices): (server: string, entry: RpcSessionActivity) => void {
  const seen = recentKeys(TOAST_KEYS);
  return (server, entry) => {
    if (entry.kind !== 'activation' && entry.kind !== 'failure') return;
    const tab = Tabs.List().find(item => item.server === server && item.sessionId === entry.sessionID);
    if (tab === undefined || !seen.add(activityKey(entry))) return;
    if (entry.kind === 'activation') {
      Toast.Info(texts.MEMORY, activityText(entry));
      return;
    }
    const front = Sessions.Routed();
    const inFront = front?.id === entry.sessionID && front.serverId === server;
    // The menu has the error itself, which is too long for a toast.
    const toast = Toast.Show({
      title: tab.title,
      description: texts.desktopFailure(entry.role),
      variant: 'error',
      ...(inFront ? {} : { actions: [{ label: texts.OPEN_SESSION, run: () => Tabs.Focus(tab.id) }] }),
    });
    setTimeout(() => toast.Dismiss(), FAILURE_SHOWN_FOR);
  };
}

/**
 * The desktop part (`./gui-experimental`) for OpenCode Desktop 2.7 and later: a composer pill with
 * a memory menu, the observations dialog, a settings page and toasts. The app runs the setup once
 * per window; a failure in it is logged and never reaches the app.
 */
export default plugin.defineWindow(ctx => {
  try {
    const store = createStore(ctx, activityToasts(ctx.services));
    addPill(ctx, store, createActions(ctx, store));
    addSettings(ctx, store);
  } catch (error) {
    console.error('[mastra-om] desktop part failed to start', error);
  }
});
