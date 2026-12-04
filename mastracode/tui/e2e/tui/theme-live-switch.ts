import type { McE2eScenario, McE2eScenarioRuntime, McE2eTerminal } from './types.js';

function statusLines(terminal: McE2eTerminal): string[] {
  const text = terminal.serializeHistory?.().output ?? terminal.serialize().view;
  return text.match(/Theme: \w+ \(preference: [^)]+\)/g) ?? [];
}

/** Run /theme status and wait for its new line, so an older status line on screen can't satisfy the check. */
async function expectThemeStatus(terminal: McE2eTerminal, runtime: McE2eScenarioRuntime, expected: string) {
  const before = statusLines(terminal).length;
  terminal.submit('/theme status');
  const deadline = Date.now() + 8_000;
  while (statusLines(terminal).length <= before) {
    if (Date.now() > deadline) throw new Error(`/theme status printed nothing\n\n${terminal.serialize().view}`);
    await runtime.sleep(50);
  }
  const latest = statusLines(terminal).at(-1);
  if (latest !== expected) throw new Error(`Expected "${expected}", received "${latest}"`);
}

export const themeLiveSwitchScenario: McE2eScenario = {
  name: 'theme-live-switch',
  description:
    'Switch the terminal between dark and light while Mastra Code runs and verify the auto theme follows, while a pinned theme does not.',
  testName: 'follows terminal light/dark switches in auto mode and keeps a pinned theme',
  async run({ terminal, runtime }) {
    const setColorScheme = terminal.setColorScheme;
    if (!setColorScheme) throw new Error('theme-live-switch needs a terminal that can switch color schemes');
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:/i, terminal);
    await expectThemeStatus(terminal, runtime, 'Theme: dark (preference: auto)');

    setColorScheme('light', '#fafafa');
    // Let the theme re-check the background before asking for status.
    await runtime.sleep(300);
    await expectThemeStatus(terminal, runtime, 'Theme: light (preference: auto)');
    runtime.printScreen('after switching to light', terminal);

    setColorScheme('dark', '#101010');
    // Let the theme re-check the background before asking for status.
    await runtime.sleep(300);
    await expectThemeStatus(terminal, runtime, 'Theme: dark (preference: auto)');

    terminal.submit('/theme dark');
    await runtime.waitForScreenText(/Theme set to dark/, terminal, 8_000);
    setColorScheme('light', '#ffffff');
    await runtime.sleep(500);
    await expectThemeStatus(terminal, runtime, 'Theme: dark (preference: dark)');
    runtime.printScreen('pinned dark after switching to light', terminal);
  },
};
