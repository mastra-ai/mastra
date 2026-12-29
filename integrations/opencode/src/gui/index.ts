import type { RpcSessionActivity } from '../rpc.js';
import * as texts from '../texts.js';
import { activityKey, recentKeys, toastText } from '../ui/format.js';
import { createActions } from './actions.js';
import { plugin } from './host.js';
import { memoryMenu } from './menu.js';
import { addObservations } from './observations.js';
import { addPill } from './pill.js';
import { addSettings } from './settings.js';
import { createStore } from './store.js';

const TOAST_KEYS = 200;

// For sessions open in a tab; every location forwards the same event, so each entry toasts once.
function activityToasts({ Tabs, Toast }: WindowServices): (server: string, entry: RpcSessionActivity) => void {
  const seen = recentKeys(TOAST_KEYS);
  return (server, entry) => {
    const toast = toastText(entry);
    if (toast === undefined) return;
    const open = Tabs.List().some(tab => tab.server === server && tab.sessionId === entry.sessionID);
    if (!open || !seen.add(activityKey(entry))) return;
    if (toast.error) Toast.Error(texts.MEMORY, toast.text);
    else Toast.Info(texts.MEMORY, toast.text);
  };
}

/**
 * The desktop part (`./gui-experimental`) for OpenCode Desktop 2.6 and later: a composer pill with
 * a memory menu, the observations dialog, a settings page and toasts. The app runs the setup once
 * per window; a failure in it is logged and never reaches the app.
 */
export default plugin.defineWindow(ctx => {
  try {
    const store = createStore(ctx, activityToasts(ctx.services));
    const actions = createActions(ctx.services, store);
    const openObservations = addObservations(ctx, store);
    addPill(ctx, store, (view, target) =>
      memoryMenu({ services: ctx.services, store, actions, openObservations }, view, target),
    );
    addSettings(ctx, store);
  } catch (error) {
    console.error('[mastra-om] desktop part failed to start', error);
  }
});
