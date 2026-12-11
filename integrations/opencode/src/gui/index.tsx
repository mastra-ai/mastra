import { Plugin, SettingsPage, Style } from '@opencode/plugin/gui';
import { addPill } from './pill.js';
import { settingsPage } from './settings.js';
import { createStatusStore } from './status.js';
import css from './styles.css?inline';

/**
 * The OpenCode desktop part, loaded from the package's `./gui-experimental` export. OpenCode marks
 * desktop plugins experimental, and so is this part: the SDK may change between releases.
 *
 * It adds a composer pill with the session's memory counter and a menu (status, thresholds,
 * models, recent activity, observations, attach and clear), and a settings page for the two
 * thresholds. The host gives it the server part's id. Setup stays synchronous and keeps every
 * piece of state inside it: the host runs it once per window and again after each reload. A
 * failure while it registers is logged and leaves the window without the memory UI; it never
 * reaches the host.
 */
export default Plugin.define({
  setup(ctx) {
    try {
      ctx.add(Style, css);
      const store = createStatusStore();
      addPill(ctx, store);
      ctx.add(SettingsPage, settingsPage(ctx));
    } catch (error) {
      console.error('[mastra-om] desktop part failed to start', error);
    }
  },
});
