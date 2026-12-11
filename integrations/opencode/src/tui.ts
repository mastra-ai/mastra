import { Plugin } from '@opencode/plugin/tui';

/**
 * TUI part of the plugin: the memory indicator under the prompt, the sidebar section, toasts and
 * the `/memory` commands. Everything loads inside `setup`, so importing `@mastra/opencode/tui`
 * outside the TUI, as the package check does, needs neither Solid nor OpenTUI.
 */
export default Plugin.define({
  id: 'mastra-om.tui',
  /** Installs the TUI part; a failure shows one toast and leaves the host untouched. */
  async setup(context) {
    try {
      const { install } = await import('./tui/install.js');
      return install(context);
    } catch (error) {
      console.error('[mastra-om] The TUI part failed to start', error);
      context.ui.toast.show({ title: 'Memory', message: 'Memory could not load in this terminal. See the log.', variant: 'error' });
      return undefined;
    }
  },
});
