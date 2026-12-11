import { Plugin, SettingsPage, Style, createKeyed } from '@opencode/plugin/gui';
import type { Context, ServerRef } from '@opencode/plugin/gui';
import type { RpcSessionActivity } from '../rpc.js';
import { activityKey, recentKeys } from '../ui/format.js';
import { createActions } from './actions.js';
import { activityToast } from './format.js';
import { addPill } from './pill.js';
import { settingsPage } from './settings.js';
import { createStatusStore } from './status.js';
import type { StatusStore } from './status.js';
import css from './styles.css?inline';

/** How many activity keys the toast filter remembers. */
const TOAST_KEYS = 200;

/**
 * Shows a toast for an activation or a failure of a session open in one of the window's tabs.
 * Every location that loaded the server part forwards the same event, so each entry toasts once.
 */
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

/**
 * Follows the event feed of every server with a session open in a tab, so a tab on a server
 * whose session was never routed still toasts. `sessions.list()` lists the open tabs of every
 * server, and a feed costs one listener on the app's existing stream.
 */
function followOpenServers(ctx: Context, store: StatusStore): void {
  createKeyed(
    () => [...new Set(ctx.sessions.list().map(session => session.server.id))].sort().join('\n'),
    () => {
      for (const session of ctx.sessions.list()) store.follow(session.server);
    },
  );
}

/**
 * The OpenCode desktop part, loaded from the package's `./gui-experimental` export. OpenCode marks
 * desktop plugins experimental, and so is this part: the SDK may change between releases.
 *
 * It adds a composer pill with the session's memory counter and a menu (status, thresholds,
 * models, recent activity, observations, attach and clear), a settings page for the two
 * thresholds, and toasts for activations and failures. The host gives it the server part's id.
 * Setup stays synchronous and keeps every piece of state inside it: the host runs it once per
 * window and again after each reload. A failure while it registers is logged and leaves the
 * window without the memory UI; it never reaches the host.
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
