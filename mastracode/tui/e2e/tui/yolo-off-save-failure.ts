import type { McE2eScenario } from './types.js';

export const yoloOffSaveFailureScenario: McE2eScenario = {
  name: 'yolo-off-save-failure',
  description:
    'Turning Auto-approve off when the change cannot be saved shows an error instead of exiting, and the TUI keeps working.',
  testName: 'shows a failed Auto-approve off save as an error and keeps running',
  env: () => ({ MASTRACODE_YOLO: null }),
  inProcessApp: ({ startMastraCodeApp }) =>
    startMastraCodeApp({
      config: { initialState: { yolo: true } },
      async onCreated({ session }) {
        // Settings only save once the session is on a thread.
        await session.thread.ensureId();
        // Simulate a storage outage for the first save of the session's preferences.
        const thread = session.thread as unknown as { saveSessionPreferences: (...args: unknown[]) => Promise<void> };
        const real = thread.saveSessionPreferences.bind(thread);
        let failed = false;
        thread.saveSessionPreferences = async (...args: unknown[]) => {
          if (!failed) {
            failed = true;
            throw new Error('storage down');
          }
          return real(...args);
        };
      },
    }),
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:|Resource ID:|>/i, terminal, 15_000);

    terminal.submit('/yolo');
    await runtime.waitForScreenText(/could not be saved/i, terminal, 8_000);
    runtime.printScreen('failed save shown as an error', terminal);

    // Still running: toggling again works and saves.
    terminal.submit('/yolo');
    await runtime.waitForScreenText(/YOLO mode ON/, terminal, 8_000);
    terminal.submit('/yolo');
    await runtime.waitForScreenText(/YOLO mode OFF/, terminal, 8_000);
    runtime.printScreen('toggled after the failure', terminal);

    terminal.keyCtrlC();
  },
};
