import type { McE2eScenario } from './types.js';

export const askUserAdvancedPromptsScenario: McE2eScenario = {
  name: 'ask-user-advanced-prompts',
  description: 'Exercise ask_user multiline, custom-response, and multi-select prompts through the real TUI.',
  testName: 'answers advanced ask_user prompt shapes in the real TUI',
  useOpenAIModel: true,
  aimockFixture: 'ask-user-advanced-prompts.json',
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    runtime.printScreen('spawned', terminal);

    await runtime.waitForScreenText(/Mastra Code|Build|Plan|Fast|Type|Press|>/i, terminal);

    terminal.submit('Exercise advanced ask_user prompts in the TUI.');
    await runtime.waitForScreenText(/Write a two-line e2e answer\?/i, terminal);
    // Free text is typed into the input itself, with the question above it.
    await runtime.waitForScreenText(/Type your answer below · Esc to skip/i, terminal);
    runtime.printScreen('multiline prompt visible', terminal);

    // An indented first line and a trailing newline: the answer reaches the tool exactly as typed (checked in
    // verifyAimockRequests); the card shows its first line.
    terminal.write('  First ask_user e2e line\\');
    terminal.write('\r');
    terminal.write('Second ask_user e2e line\\');
    terminal.write('\r');
    terminal.write('\r');
    await runtime.waitForScreenText(/✓ +First ask_user e2e line/i, terminal);
    runtime.printScreen('after multiline answer', terminal);

    await runtime.waitForScreenText(/Choose a deployment target or provide a custom one\?/i, terminal);
    await runtime.waitForScreenText(/Custom response/i, terminal);
    terminal.write('\x1b[B');
    terminal.write('\x1b[B');
    terminal.write('\r');
    await runtime.waitForScreenText(/Type your answer below · Esc to skip/i, terminal);
    // An answer that looks like a slash command: the input shows suggestions, but Enter submits `/m` as typed.
    terminal.write('/m');
    await runtime.waitForScreenText(/Switch model pack/i, terminal);
    terminal.write('\r');
    await runtime.waitForScreenText(/✓ +\/m\b/, terminal);
    runtime.printScreen('after custom response answer', terminal);

    await runtime.waitForScreenText(/Which release tasks should run\?/i, terminal);
    await runtime.waitForScreenText(/Space to toggle · Enter to confirm · Esc to skip/i, terminal);
    await runtime.waitForScreenText(/Docs.*Update documentation/i, terminal);
    await runtime.waitForScreenText(/Release notes.*Prepare notes/i, terminal);
    terminal.write(' ');
    terminal.write('\x1b[B');
    terminal.write('\x1b[B');
    terminal.write(' ');
    terminal.write('\r');
    await runtime.waitForScreenText(/Docs/i, terminal);
    await runtime.waitForScreenText(/Release notes/i, terminal);
    await runtime.waitForScreenText(/Ask user advanced prompt e2e complete\./i, terminal);
    runtime.printScreen('after multi-select answer', terminal);

    terminal.keyCtrlC();
    runtime.printScreen('after Ctrl-C', terminal);
  },
  verifyAimockRequests(requests) {
    // Tool results are sent as JSON strings ({"content":"User answered: …"}), so read them back before matching.
    const answer = '  First ask_user e2e line\nSecond ask_user e2e line\n';
    const toolResults = requests.flatMap(request =>
      ((request as { body?: { messages?: Array<{ role?: string; content?: unknown }> } }).body?.messages ?? [])
        .filter(message => message.role === 'tool' && typeof message.content === 'string')
        .map(message => {
          try {
            return String((JSON.parse(message.content as string) as { content?: unknown }).content ?? '');
          } catch {
            return String(message.content);
          }
        }),
    );
    if (!toolResults.includes('User answered: /m')) {
      throw new Error(
        `Expected the typed custom answer to reach the tool as typed (/m):\n${JSON.stringify(toolResults)}`,
      );
    }
    if (!toolResults.includes(`User answered: ${answer}`)) {
      throw new Error(
        `Expected the multiline ask_user answer to reach the tool with its indentation and trailing newline:\n${JSON.stringify(toolResults)}`,
      );
    }
  },
};
