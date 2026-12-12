import { Plugin } from '@opencode/plugin/tui';

/**
 * TUI part: footer indicator, sidebar section, toasts and `/memory`. Loads inside `setup`, so
 * importing `@mastra/opencode/tui` outside the TUI needs neither Solid nor OpenTUI.
 */
export default Plugin.define({
  id: 'mastra-om.tui',
  async setup(context) {
    try {
      const { install } = await import('./tui/install.js');
      return install(context);
    } catch (error) {
      console.error('[mastra-om] The TUI part failed to start', error);
      context.ui.toast.show({
        title: 'Memory',
        message: 'Memory could not load in this terminal. See the log.',
        variant: 'error',
      });
      return undefined;
    }
  },
});
