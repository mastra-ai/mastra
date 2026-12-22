import type { McE2eScenario, McE2eTerminal } from './types.js';

/** Screen row of the top edge of the panel in the prompt slot (the options while waiting, then the input). */
function slotRow(terminal: McE2eTerminal): number {
  const rows = terminal.serialize().view.split('\n');
  const row = rows.findLastIndex(line => line.startsWith('▄▄▄▄▄▄▄▄'));
  if (row < 0) throw new Error(`Expected the prompt slot's panel on screen\n\n${rows.join('\n')}`);
  return row;
}

export const askUserAnswerHoldsPromptScenario: McE2eScenario = {
  name: 'ask-user-answer-holds-prompt',
  description: 'Answer an ask_user option prompt and assert the input comes back where the options were.',
  testName: 'keeps the prompt in place when an inline ask_user option is selected',
  useOpenAIModel: true,
  aimockFixture: 'ask-user-answer-holds-prompt.json',
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Mastra Code|Build|Plan|Fast|Type|Press|>/i, terminal);

    terminal.submit('Ask one ask_user question and hold the reply.');
    await runtime.waitForScreenText(/Pick a rollout target\?/i, terminal);
    await runtime.waitForScreenText(/Enter to select · Esc to skip/i, terminal);
    await runtime.sleep(200);
    runtime.printScreen('waiting for an answer', terminal);
    const before = slotRow(terminal);

    terminal.write('\x1b[B');
    terminal.write('\r');
    await runtime.waitForScreenText(/✓ Production/, terminal);
    runtime.printScreen('answered', terminal);
    // The fixture holds the follow-up reply, so nothing else has been added yet: the options close and the input
    // takes their place, and the question card above keeps its height.
    const after = slotRow(terminal);
    if (after !== before) {
      throw new Error(`Answering moved the input from row ${before + 1} to row ${after + 1}`);
    }

    await runtime.waitForScreenText(/Ask user rollout answer received\./i, terminal, 10_000);
    terminal.keyCtrlC();
  },
};
