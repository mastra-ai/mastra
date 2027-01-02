import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McE2eScenario, McE2eScenarioRuntime, McE2eTerminal } from './types.js';

const externalFixtureText = 'REQUEST_ACCESS_E2E_GRANTED_FILE';

async function answerWithCustomResponse(answer: string, terminal: McE2eTerminal, runtime: McE2eScenarioRuntime) {
  await runtime.waitForScreenText(/Custom response/i, terminal);
  terminal.write('\x1b[B');
  terminal.write('\x1b[B');
  terminal.write('\r');
  await runtime.waitForScreenText(/Type your answer below · Esc to skip/i, terminal);
  terminal.write(answer);
  terminal.write('\r');
}

export const requestAccessModalScenario: McE2eScenario = {
  name: 'request-access-modal',
  description: 'Exercise typed request_access answers and same-turn allowed-path use through the real TUI.',
  testName: 'denies request_access on a typed refusal, then grants it on a typed approval in the real TUI',
  // Its own git repository, so the sibling directory below is outside the project. The OS temp directory would not
  // do: it is readable without a grant.
  projectFixture: 'long-branch',
  useOpenAIModel: true,
  aimockFixture: 'request-access-modal.json',
  prepare({ projectDir }) {
    const externalDir = join(projectDir, '..', 'request-access-e2e');
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(join(externalDir, 'allowed.txt'), `${externalFixtureText}\n`, 'utf8');
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    runtime.printScreen('spawned', terminal);

    await runtime.waitForScreenText(/Mastra Code|Build|Plan|Fast|Type|Press|>/i, terminal);

    terminal.submit('Request access to the external e2e fixture and read it.');
    await runtime.waitForScreenText(/Grant sandbox access to/i, terminal);
    await runtime.waitForScreenText(/Reason: First request_access e2e attempt\./i, terminal);
    await runtime.waitForScreenText(/Yes.*Allow access to this directory/i, terminal);
    runtime.printScreen('request access prompt visible', terminal);

    await answerWithCustomResponse("you can't have that", terminal, runtime);
    await runtime.waitForScreenText(/✗ you can't have that/, terminal);
    runtime.printScreen('after typed refusal', terminal);

    await runtime.waitForScreenText(/Reason: Second request_access e2e attempt\./i, terminal);
    await answerWithCustomResponse('approve', terminal, runtime);
    await runtime.waitForScreenText(/✓ approve/, terminal);
    await runtime.waitForScreenText(/REQUEST_ACCESS_E2E_GRANTED_FILE/, terminal);
    await runtime.waitForScreenText(/Request access e2e complete\./i, terminal);
    runtime.printScreen('after granted read', terminal);

    terminal.keyCtrlC();
    runtime.printScreen('after Ctrl-C', terminal);
  },
  verifyAimockRequests(requests) {
    const toolResult = (toolCallId: string) => {
      const message = requests
        .flatMap(
          request =>
            (request as { body?: { messages?: Array<{ tool_call_id?: string; content?: unknown }> } }).body?.messages ??
            [],
        )
        .find(message => message.tool_call_id === toolCallId);
      return JSON.stringify(message?.content ?? null);
    };
    const expectResult = (toolCallId: string, text: string) => {
      const result = toolResult(toolCallId);
      if (!result.includes(text)) throw new Error(`Expected the ${toolCallId} result to include "${text}": ${result}`);
    };

    expectResult('call_access_refused', 'Access denied');
    expectResult('call_access_refused', "They answered: you can't have that");
    expectResult('call_view_refused', 'Permission denied');
    expectResult('call_access_approved', 'Access granted');
    expectResult('call_view_approved', externalFixtureText);
  },
};
