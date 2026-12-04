import type { McE2eScenario } from './types.js';

const BACKSPACE = '\x7f';
/** Prints 60 lines tagged with `run`, so waiting for its last line can't match an earlier run's output. */
const shellCommand = (run: number) =>
  `node -e "for (let i = 0; i < 60; i++) console.log('mc-fill-${run}-line-' + String(i).padStart(2, '0'))"`;

type Terminal = Parameters<McE2eScenario['run']>[0]['terminal'];

/** The screen row of the prompt panel's top edge (the input box sits right under it). */
function promptRow(terminal: Terminal): number {
  const rows = terminal.serialize().view.split('\n');
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]!.startsWith('▄▄▄▄▄▄▄▄')) return index;
  }
  throw new Error(`No prompt panel on screen\n\n${terminal.serialize().view}`);
}

/** Waits until the screen stops changing (the last command finished and its row settled). */
async function waitForStillScreen(
  terminal: Terminal,
  runtime: Parameters<McE2eScenario['run']>[0]['runtime'],
): Promise<void> {
  let last = '';
  for (let tries = 0; tries < 50; tries++) {
    const view = terminal.serialize().view;
    if (view === last) return;
    last = view;
    await runtime.sleep(200);
  }
  throw new Error(`The screen kept changing\n\n${last}`);
}

export const slashSuggestionsPromptRowScenario: McE2eScenario = {
  name: 'slash-suggestions-prompt-row',
  description: 'The input stays on its row while slash suggestions open, narrow, widen and close.',
  testName: 'keeps the input on the same row while slash suggestions narrow, widen and close',
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:/i, terminal);
    await runtime.waitForScreenText(/→/, terminal, 10_000);

    // A conversation taller than the screen, so the input sits at the bottom.
    for (let run = 0; run < 6; run++) {
      terminal.submit(`!${shellCommand(run)}`);
      await runtime.waitForScreenText(new RegExp(`mc-fill-${run}-line-59`), terminal, 10_000);
    }
    await waitForStillScreen(terminal, runtime);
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
    // Closing the list leaves the input on its row too, with the rows the list took empty under it (pi's editor).
    const closed = promptRow(terminal);
    if (closed !== open) {
      throw new Error(`Expected the input to stay on row ${open} once the suggestions closed, got ${closed}`);
    }
    if (!/build|plan/i.test(terminal.serialize().view.split('\n')[closed + 3] ?? '')) {
      throw new Error(`Expected the status line right under the input\n\n${terminal.serialize().view}`);
    }

    terminal.keyCtrlC();
  },
};
