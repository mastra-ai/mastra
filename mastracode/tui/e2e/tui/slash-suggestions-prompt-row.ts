import type { McE2eScenario } from './types.js';

const BACKSPACE = '\x7f';
const shellCommand = `node -e "for (let i = 0; i < 60; i++) console.log('mc-fill-line-' + String(i).padStart(2, '0'))"`;

type Terminal = Parameters<McE2eScenario['run']>[0]['terminal'];

/** The screen row of the prompt panel's top edge (the input box sits right under it). */
function promptRow(terminal: Terminal): number {
  const rows = terminal.serialize().view.split('\n');
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]!.startsWith('▄▄▄▄▄▄▄▄')) return index;
  }
  throw new Error(`No prompt panel on screen\n\n${terminal.serialize().view}`);
}

export const slashSuggestionsPromptRowScenario: McE2eScenario = {
  name: 'slash-suggestions-prompt-row',
  description:
    'The input stays on its row while slash suggestions narrow and widen, and returns to the bottom when they close.',
  testName:
    'keeps the input on the same row while slash suggestions narrow and returns it to the bottom when they close',
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:/i, terminal);
    await runtime.waitForScreenText(/→/, terminal, 10_000);

    // A conversation taller than the screen, so the input sits at the bottom.
    for (let run = 0; run < 6; run++) {
      terminal.submit(`!${shellCommand}`);
      await runtime.waitForScreenText(/mc-fill-line-59/i, terminal, 10_000);
      await runtime.sleep(300);
    }
    runtime.printScreen('conversation taller than the screen', terminal);
    const bottom = promptRow(terminal);

    terminal.write('/');
    await runtime.waitForScreenText(/Clone the current thread/i, terminal, 10_000);
    const open = promptRow(terminal);
    if (open >= bottom) throw new Error(`Expected the suggestions to open under the input (${open} vs ${bottom})`);

    for (const [typed, shown] of [
      ['m', /\/ m\b/],
      ['o', /\/ mo\b/],
      ['d', /\/ mod\b/],
      ['e', /\/ mode\b/],
      ['l', /\/ model\b/],
      ['s', /\/ models\b/],
    ] as const) {
      terminal.write(typed);
      await runtime.waitForScreenText(shown, terminal, 5_000);
      await runtime.sleep(150);
      const row = promptRow(terminal);
      if (row !== open) {
        throw new Error(
          `Input moved from row ${open} to ${row} after typing "${typed}"\n\n${terminal.serialize().view}`,
        );
      }
    }
    runtime.printScreen('narrowed suggestions', terminal);

    for (let i = 0; i < 6; i++) {
      terminal.write(BACKSPACE);
      await runtime.sleep(150);
      if (promptRow(terminal) !== open) {
        throw new Error(`Input moved after Backspace ${i + 1}\n\n${terminal.serialize().view}`);
      }
    }

    terminal.write(BACKSPACE);
    await runtime.sleep(300);
    const closed = promptRow(terminal);
    if (closed !== bottom) {
      throw new Error(`Expected the input back at row ${bottom} once the suggestions closed, got ${closed}`);
    }
    const rows = terminal.serialize().view.split('\n');
    if (!/build|plan/i.test(rows[rows.length - 1] ?? '')) {
      throw new Error(
        `Expected the status line on the last row, no blank rows under it\n\n${terminal.serialize().view}`,
      );
    }

    terminal.keyCtrlC();
  },
};
