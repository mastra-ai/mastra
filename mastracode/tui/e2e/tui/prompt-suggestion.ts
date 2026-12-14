import { execFileSync } from 'node:child_process';
import { expect } from './expect.js';
import { selectMenuRow } from './menu-navigation.js';
import type { McE2eScenario, McE2eScenarioRuntime, McE2eTerminal } from './types.js';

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

/** Turns prompt suggestions on or off through `/settings` and closes it. */
async function setPromptSuggestions(
  terminal: McE2eTerminal,
  runtime: McE2eScenarioRuntime,
  value: 'On' | 'Off',
): Promise<void> {
  terminal.submit('/settings');
  // The prompt row, which may hold a suggestion, looks like a highlighted row until the menu replaces it.
  await runtime.waitForScreenText(/Prompt suggestions\s+O(n|ff)/, terminal);
  await selectMenuRow(terminal, /Prompt suggestions/i);
  await runtime.waitForScreenText(/Suggest a next message after each reply/, terminal);
  // The submenu lists On, then Off.
  terminal.write(value === 'On' ? '\x1b[A' : '\x1b[B');
  terminal.write('\r');
  await runtime.waitForScreenText(new RegExp(`Prompt suggestions\\s+${value}`), terminal);
  terminal.write('\x1b');
}

export const promptSuggestionScenario: McE2eScenario = {
  name: 'prompt-suggestion',
  description:
    'After a reply, show the predicted next message dimmed in the empty input, fill it in with Tab, drop it when the person types, and follow /settings on the next reply.',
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

    // Turned off in /settings, the next reply makes no suggestion, without a restart.
    terminal.write('\x7f');
    await setPromptSuggestions(terminal, runtime, 'Off');
    terminal.submit('Ship it.');
    await runtime.waitForScreenText(/Shipped the upload retry\./, terminal);

    // Turned back on, the reply after that makes one again.
    await setPromptSuggestions(terminal, runtime, 'On');
    terminal.submit('Tag the release.');
    await runtime.waitForScreenText(/Tagged the release\./, terminal);
    await runtime.waitForScreenText(/→ yes, add the tests too\s*$/m, terminal);
    runtime.printScreen('suggestion back on', terminal);

    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    const suggestions = suggestionRequests(requests);
    if (suggestions.length !== 3) {
      throw new Error(
        `Expected one suggestion request per turn finished with suggestions on (3), received ${suggestions.length}`,
      );
    }
    for (const request of suggestions) {
      // The low-cost sibling of the session's openai/gpt-5.4-mini, as observational memory's 'auto' picks.
      if (request.body?.model !== 'gpt-6-luna') {
        throw new Error(`Expected the suggestion to use gpt-6-luna, received ${request.body?.model}`);
      }
    }
  },
};

function quoteSql(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export const promptSuggestionResumeScenario: McE2eScenario = {
  name: 'prompt-suggestion-resume',
  description: 'Open a thread whose last reply has a saved suggestion and offer it in the empty input.',
  testName: 'offers the suggestion saved on a resumed thread',
  enablePromptSuggestions: true,
  prepare({ dbPath, projectDir }) {
    const now = new Date('2026-06-13T12:00:00.000Z');
    const resourceId = 'mc-e2e-prompt-suggestion-resume-resource';
    const threadId = 'thread-mc-e2e-prompt-suggestion-resume';
    const replyId = 'msg-prompt-suggestion-resume-reply';
    const metadata = JSON.stringify({
      projectPath: projectDir,
      mastra: { promptSuggestion: { text: 'Run the full test suite', afterMessageId: replyId } },
    });
    const userContent = JSON.stringify({ format: 2, parts: [{ type: 'text', text: 'Fix the flaky upload test.' }] });
    const replyContent = JSON.stringify({
      format: 2,
      parts: [{ type: 'text', text: 'Fixed the race in the upload test. Want me to run the full suite?' }],
    });
    const sql = `
insert into mastra_threads (id, resourceId, title, metadata, createdAt, updatedAt)
values (${quoteSql(threadId)}, ${quoteSql(resourceId)}, 'E2E saved suggestion fixture', ${quoteSql(metadata)}, ${quoteSql(now.toISOString())}, ${quoteSql(now.toISOString())});
insert into mastra_messages (id, thread_id, content, role, type, createdAt, resourceId)
values
  ('msg-prompt-suggestion-resume-user', ${quoteSql(threadId)}, ${quoteSql(userContent)}, 'user', 'v2', ${quoteSql(now.toISOString())}, ${quoteSql(resourceId)}),
  (${quoteSql(replyId)}, ${quoteSql(threadId)}, ${quoteSql(replyContent)}, 'assistant', 'v2', ${quoteSql(new Date(now.getTime() + 1000).toISOString())}, ${quoteSql(resourceId)});
`;
    execFileSync('sqlite3', [dbPath], { input: sql });
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Mastra Code|Project:/i, terminal);

    terminal.submit('/threads');
    await runtime.waitForScreenText(/E2E saved suggestion fixture/i, terminal, 8_000);
    terminal.write('saved suggestion');
    await runtime.waitForScreenText(/E2E saved suggestion fixture/i, terminal, 8_000);
    terminal.write('\r');

    await runtime.waitForScreenText(/Want me to run the full suite\?/, terminal, 8_000);
    await runtime.waitForScreenText(/→ Run the full test suite\s*$/m, terminal, 8_000);
    runtime.printScreen('saved suggestion shown', terminal);

    terminal.keyCtrlC();
  },
};
