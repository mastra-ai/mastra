import type { McE2eScenario } from './types.js';

type Message = { role?: string; tool_call_id?: string; content?: unknown };

function messagesOf(request: unknown): Message[] {
  return (request as { body?: { messages?: Message[] } }).body?.messages ?? [];
}

/** Tool results go back as JSON strings ({"content":"User answered: …"}) or plain text, so read them back before matching. */
function toolResult(message: Message): string {
  const content = String(message.content ?? '');
  try {
    return String((JSON.parse(content) as { content?: unknown }).content ?? content);
  } catch {
    return content;
  }
}

export const askUserTypedAbortScenario: McE2eScenario = {
  name: 'ask-user-typed-abort',
  description: 'Ctrl+C on an unanswered typed ask_user question aborts the run; Esc skips the question.',
  testName: 'aborts the run on Ctrl+C and skips on Esc while a typed ask_user question waits',
  useOpenAIModel: true,
  aimockFixture: 'ask-user-typed-abort.json',
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Mastra Code|Build|Plan|Fast|Type|Press|>/i, terminal);

    // Ctrl+C with a half-typed answer aborts the run instead of answering or skipping the question.
    terminal.submit('Ask a typed question I will abort.');
    await runtime.waitForScreenText(/Which branch should ship\?/i, terminal);
    await runtime.waitForScreenText(/Type your answer below · Esc to skip/i, terminal);
    terminal.write('mai');
    await runtime.waitForScreenText(/mai/, terminal);
    terminal.keyCtrlC();
    await runtime.waitForScreenText(/✗ \(cancelled\)/, terminal, 10_000);
    await runtime.sleep(1_000);
    runtime.printScreen('after Ctrl+C', terminal);

    // Esc skips the question, and the run goes on with "(skipped)".
    terminal.write('\x7f\x7f\x7f');
    terminal.submit('Ask a typed question I will skip.');
    await runtime.waitForScreenText(/Which tag should ship\?/i, terminal);
    await runtime.waitForScreenText(/Type your answer below · Esc to skip/i, terminal);
    terminal.write('\x1b');
    await runtime.waitForScreenText(/Skipped question acknowledged\./i, terminal, 10_000);
    runtime.printScreen('after Esc', terminal);

    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    const conversations = requests.map(request => messagesOf(request).filter(message => message.role !== 'system'));
    // Aborting records the call as aborted in history; the run is never resumed with the question's result.
    const resumed = conversations.some(messages => messages.at(-1)?.tool_call_id === 'call_ask_abort');
    const abortResults = conversations.flatMap(messages =>
      messages.filter(message => message.tool_call_id === 'call_ask_abort').map(message => toolResult(message)),
    );
    if (resumed || abortResults.length === 0 || abortResults.some(result => result !== 'Aborted by the user')) {
      throw new Error(
        `Expected Ctrl+C to abort the run, not answer or skip the question:\n${JSON.stringify(abortResults)}`,
      );
    }
    const skipResults = conversations.flatMap(messages =>
      messages.filter(message => message.tool_call_id === 'call_ask_skip').map(message => toolResult(message)),
    );
    if (!skipResults.includes('User answered: (skipped)')) {
      throw new Error(`Expected Esc to skip the second question:\n${JSON.stringify(skipResults)}`);
    }
  },
};
