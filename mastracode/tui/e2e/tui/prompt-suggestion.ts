import { expect } from './expect.js';
import type { McE2eScenario } from './types.js';

const SUGGESTION_SYSTEM_PROMPT = 'You predict the next message a user will send';

type ChatRequest = { body?: { model?: string; messages?: Array<{ role?: string; content?: unknown }> } };

function suggestionRequests(requests: unknown[]): ChatRequest[] {
  return (requests as ChatRequest[]).filter(request =>
    request.body?.messages?.some(
      message =>
        message.role === 'system' &&
        typeof message.content === 'string' &&
        message.content.includes(SUGGESTION_SYSTEM_PROMPT),
    ),
  );
}

export const promptSuggestionScenario: McE2eScenario = {
  name: 'prompt-suggestion',
  description:
    'After a reply, show the predicted next message dimmed in the empty input, fill it in with Tab, and drop it when the person types.',
  testName: 'offers the predicted next message in the input after a reply and fills it in on Tab',
  useOpenAIModel: true,
  enablePromptSuggestions: true,
  aimockFixture: 'prompt-suggestion.json',
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:/i, terminal);

    terminal.submit('Add a retry to the upload client.');
    await runtime.waitForScreenText(/Want me to add tests for it too\?/, terminal);
    // The suggestion takes the empty input's place, after the prompt glyph.
    await runtime.waitForScreenText(/→ yes, add the tests too\s*$/m, terminal);
    runtime.printScreen('suggestion shown', terminal);

    // Tab fills it in as real input the person can keep editing.
    terminal.write('\t');
    terminal.write(' please');
    await runtime.waitForScreenText(/→ yes, add the tests too please\s*$/m, terminal);
    terminal.write('\r');
    await runtime.waitForScreenText(/Tests added for the upload retry\./, terminal);

    // The next reply gets a fresh suggestion; typing anything dismisses it.
    await runtime.waitForScreenText(/→ yes, add the tests too\s*$/m, terminal);
    terminal.write('n');
    await runtime.waitForScreenText(/→ n\s*$/m, terminal);
    expect(terminal.serialize().view).not.toMatch(/→ yes, add the tests too\s*$/m);
    runtime.printScreen('suggestion dismissed', terminal);

    terminal.write('\x7f');
    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    const suggestions = suggestionRequests(requests);
    if (suggestions.length !== 2) {
      throw new Error(`Expected one suggestion request per finished turn (2), received ${suggestions.length}`);
    }
    for (const request of suggestions) {
      // The low-cost sibling of the session's openai/gpt-5.4-mini, as observational memory's 'auto' picks.
      if (request.body?.model !== 'gpt-6-luna') {
        throw new Error(`Expected the suggestion to use gpt-6-luna, received ${request.body?.model}`);
      }
    }
  },
};
