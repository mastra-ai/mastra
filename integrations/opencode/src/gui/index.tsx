import { Plugin, SettingsPage, Style, createKeyed } from '@opencode/plugin/gui';
import type { Context, ServerRef } from '@opencode/plugin/gui';
import type { RpcActivity, RpcSessionActivity } from '../rpc.js';
import * as texts from '../texts.js';
import { activityKey, recentKeys, toastText } from '../ui/format.js';
import { createActions } from './actions.js';
import { addPill } from './pill.js';
import { settingsPage } from './settings.js';
import { createStatusStore } from './status.js';
import type { StatusStore } from './status.js';
import css from './styles.css?inline';

const TOAST_KEYS = 200;

function activityToast(
  entry: RpcActivity,
): { title: string; description: string; variant: 'default' | 'error' } | undefined {
  const toast = toastText(entry);
  return toast && { title: texts.MEMORY, description: toast.text, variant: toast.error ? 'error' : 'default' };
}

// For sessions open in a tab; every location forwards the same event, so each entry toasts once.
function createActivityToasts(ctx: Context): (server: ServerRef, entry: RpcSessionActivity) => void {
  const seen = recentKeys(TOAST_KEYS);
  return (server, entry) => {
    const toast = activityToast(entry);
    if (toast === undefined) return;
    const open = ctx.sessions.list().some(session => session.server.id === server.id && session.id === entry.sessionID);
    if (!open || !seen.add(activityKey(entry))) return;
    ctx.toast.show(toast);
  };
}

// `sessions.list()` covers open tabs on every server, so a tab never routed still toasts.
function followOpenServers(ctx: Context, store: StatusStore): void {
  createKeyed(
    () => [...new Set(ctx.sessions.list().map(session => session.server.id))].sort().join('\n'),
    () => {
      for (const session of ctx.sessions.list()) store.follow(session.server);
    },
  );
}

/**
 * The desktop part (`./gui-experimental`), experimental as OpenCode's desktop plugin SDK is: a
 * composer pill with a memory menu, a settings page and toasts. Setup is synchronous and runs per
 * window; a failure in it is logged and never reaches the host.
 */
export default Plugin.define({
  setup(ctx) {
    try {
      ctx.add(Style, css);
      const store = createStatusStore(createActivityToasts(ctx));
      followOpenServers(ctx, store);
      addPill(ctx, store, createActions(ctx, store));
      ctx.add(SettingsPage, settingsPage(ctx, store));
    } catch (error) {
      console.error('[mastra-om] desktop part failed to start', error);
    }
  },
});
