import stripAnsi from 'strip-ansi';

import { expect } from './expect.js';
import type { McE2eScenario } from './types.js';

function countMatches(terminal: any, pattern: RegExp): number {
  return stripAnsi(terminal.serialize().view).match(new RegExp(pattern.source, 'gi'))?.length ?? 0;
}

export const alwaysAllowRevokeScenario: McE2eScenario = {
  name: 'always-allow-revoke',
  description:
    '"Always allow" on a tool approval lets the next tool in that category run, /permissions lists it for the thread, and /permissions revoke brings the prompt back.',
  testName: 'shows and revokes an "Always allow" category grant in the real TUI',
  useOpenAIModel: true,
  aimockFixture: 'always-allow-revoke.json',
  env: () => ({ MASTRACODE_YOLO: null }),
  inProcessApp: ({ startMastraCodeApp }) =>
    startMastraCodeApp({
      config: { initialState: { yolo: false } },
    }),
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await (expect(terminal.getByText(/Project:|Resource ID:|>/gi, { full: true, strict: false })) as any).toBeVisible();

    terminal.submit('Run the always allow e2e commands.');
    await runtime.waitForScreenText(/Allow execute_command\?/, terminal, 15_000);
    runtime.printScreen('first approval visible', terminal);
    terminal.write('a');

    // The second execute_command in the same turn runs without asking.
    await runtime.waitForScreenText(/ALWAYS_ALLOW_TWO_RAN/, terminal, 15_000);
    await runtime.waitForScreenText(/Always allow e2e turn complete\./, terminal, 15_000);
    if (countMatches(terminal, /Allow execute_command\?/) > 0) {
      throw new Error('The second execute_command asked again after "Always allow"');
    }

    terminal.submit('/permissions');
    await runtime.waitForScreenText(/Always Allowed on This Thread/i, terminal, 8_000);
    await runtime.waitForScreenText(/Categories: execute/i, terminal, 8_000);
    runtime.printScreen('/permissions with grant', terminal);

    terminal.submit('/permissions revoke exec');
    await runtime.waitForScreenText(/Invalid category: exec\. Must be one of/, terminal, 8_000);
    terminal.submit('/permissions revoke execute');
    await runtime.waitForScreenText(/Revoked "always allow" for execute on this thread\./, terminal, 8_000);
    terminal.submit('/permissions revoke execute');
    await runtime.waitForScreenText(/No "always allow" grant for execute on this thread\./, terminal, 8_000);
    runtime.printScreen('after revoke', terminal);

    terminal.submit('Run the always allow e2e command after revoking.');
    await runtime.waitForScreenText(/Allow execute_command\?/, terminal, 15_000);
    runtime.printScreen('approval back after revoke', terminal);
    terminal.write('y');
    await runtime.waitForScreenText(/ALWAYS_ALLOW_THREE_RAN/, terminal, 15_000);

    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    const body = JSON.stringify(requests);
    for (const needle of ['call_always_allow_e2e_two', 'call_always_allow_e2e_three']) {
      if (!body.includes(needle)) throw new Error(`Expected AIMock request flow to include ${needle}`);
    }
  },
};
