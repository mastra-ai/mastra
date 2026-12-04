import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McE2eScenario, McE2eTerminal } from './types.js';

/** Waits until `pattern` is anywhere in the terminal, scrollback included (the preview may be off-screen). */
async function waitForHistoryText(terminal: McE2eTerminal, pattern: RegExp, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pattern.test(terminal.serializeHistory?.().output ?? '')) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pattern} in the terminal history`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** History rows above the shell box's running call, which have scrolled off the screen. */
function rowsAboveRunningCall(history: string): string[] {
  const rows = history.split('\n');
  const running = rows.findIndex(row => row.includes('Streaming forty lines'));
  return running < 0 ? [] : rows.slice(0, running);
}

export const shellBoxStreamingScrollbackScenario: McE2eScenario = {
  name: 'shell-box-streaming-scrollback',
  description:
    'Verify that a command streaming output into a shell box taller than the screen leaves the scrollback alone: no full redraws, and the rows above the running call stay as they were.',
  testName: 'keeps the scrollback while a command streams into a tall shell box',
  projectFixture: 'long-branch',
  useOpenAIModel: true,
  aimockFixture: 'shell-box-streaming-scrollback.json',
  prepare({ appDataDir }) {
    const settingsPath = join(appDataDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as any;
    settings.preferences = { ...settings.preferences, previewLines: 2 };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:/i, terminal);

    // In a 12-row terminal the shell box is taller than the screen, so its top is in the scrollback.
    terminal.resize(120, 12);
    terminal.submit('Run the streaming command.');
    await waitForHistoryText(terminal, /streaming line 5\b/i, 60_000);
    const clearsBefore = terminal.scrollbackClears?.() ?? 0;
    const aboveBefore = rowsAboveRunningCall(terminal.serializeHistory?.().output ?? '');
    if (!aboveBefore.some(row => row.includes('╭'))) {
      throw new Error(`Expected the box's first rows in the scrollback\n\n${aboveBefore.join('\n')}`);
    }
    // Scroll a screen up into the history, as you would to read back while the command runs.
    terminal.scrollViewport?.(-12);
    const scrolledView = terminal.serialize().view;

    await waitForHistoryText(terminal, /streaming line 30\b/i, 20_000);
    const clears = (terminal.scrollbackClears?.() ?? 0) - clearsBefore;
    if (clears > 0) {
      throw new Error(`Expected no full redraws while the command streamed, got ${clears}`);
    }
    const aboveAfter = rowsAboveRunningCall(terminal.serializeHistory?.().output ?? '');
    if (aboveAfter.join('\n') !== aboveBefore.join('\n')) {
      throw new Error('Expected the rows above the running call to stay the same while output streamed');
    }
    const viewAfter = terminal.serialize().view;
    if (viewAfter !== scrolledView) {
      throw new Error(
        `Expected the scrolled view to stay put while output streamed\n\nbefore:\n${scrolledView}\n\nafter:\n${viewAfter}`,
      );
    }
    terminal.scrollViewport?.(1000);

    await waitForHistoryText(terminal, /Streaming complete\./i, 20_000);
    runtime.printScreen('tall shell box after streaming', terminal);
    terminal.keyCtrlC();
  },
};
