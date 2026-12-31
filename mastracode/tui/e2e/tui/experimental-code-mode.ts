import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { selectMenuRow } from './menu-navigation.js';
import type { McE2eScenario } from './types.js';

export const experimentalCodeModeSettingsScenario: McE2eScenario = {
  name: 'experimental-code-mode-settings',
  description: 'Turn experimental Code Mode on through the real TUI settings overlay.',
  testName: 'persists experimental Code Mode on with a restart notice',
  env({ appDataDir }) {
    return { MC_E2E_CODE_MODE_SETTINGS_PATH: join(appDataDir, 'settings.json') };
  },
  prepare({ appDataDir }) {
    const settingsPath = join(appDataDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.backgroundTools = { enabled: false };
    writeFileSync(settingsPath, JSON.stringify(settings));
  },
  async run({ terminal, runtime }) {
    await runtime.waitForScreenText(/Mastra Code|Build|Plan|Fast|Type|Press|>/i, terminal);
    const runConfig = JSON.parse(process.env.MC_E2E_RUNS_JSON ?? '[]').find(
      (config: { scenarioName?: string }) => config.scenarioName === 'experimental-code-mode-settings',
    ) as { env?: Record<string, string | null> } | undefined;
    const settingsPath = runConfig?.env?.MC_E2E_CODE_MODE_SETTINGS_PATH;
    if (!settingsPath) throw new Error('Missing Code Mode settings path');
    const readSettings = () => JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (readSettings().experimentalCodeMode === true) throw new Error('Experimental Code Mode must default off');

    terminal.submit('/settings');
    await runtime.waitForScreenText(/Settings/i, terminal);
    await selectMenuRow(terminal, /Experimental Code Mode/i);
    await runtime.waitForScreenText(/tool calls inside it follow your approval rules/i, terminal);
    terminal.write('\x1b[A');
    terminal.write('\r');
    await runtime.waitForScreenText(/Experimental Code Mode\s+On/i, terminal);
    const after = readSettings();
    if (after.experimentalCodeMode !== true) throw new Error('Experimental Code Mode was not saved as enabled');
    if (after.backgroundTools?.enabled !== false) throw new Error('Changing Code Mode modified background tools');
    terminal.write('\x1b');
    await runtime.waitForScreenText(/Experimental Code Mode: on \(restart required\)/i, terminal);
  },
};

export const experimentalCodeModeRuntimeScenario: McE2eScenario = {
  name: 'experimental-code-mode-runtime',
  description: 'Run a real Code Mode program whose nested shell command asks for approval.',
  testName: 'asks only for the nested shell command and renders the finished Code Mode call',
  useOpenAIModel: true,
  aimockFixture: 'experimental-code-mode-runtime.json',
  // Approvals must reach the TUI rather than being auto-approved.
  env: () => ({ MASTRACODE_YOLO: null }),
  prepare({ appDataDir }) {
    const settingsPath = join(appDataDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.experimentalCodeMode = true;
    writeFileSync(settingsPath, JSON.stringify(settings));
  },
  async inProcessApp({ startMastraCodeApp }) {
    return startMastraCodeApp({ config: { initialState: { yolo: false } } });
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Resource ID:/i, terminal);

    terminal.submit('Run the real Code Mode program.');
    // The program itself runs without a prompt; its shell command asks under its own name.
    await runtime.waitForScreenText(/Allow execute_command\?/, terminal, 15_000);
    if (/Allow execute\?/.test(terminal.serialize().view)) {
      throw new Error('The execute call itself asked for approval');
    }
    runtime.printScreen('nested shell approval', terminal);
    terminal.write('y');

    await runtime.waitForScreenText(/Real Code Mode program finished\./, terminal, 15_000);
    await runtime.waitForScreenText(/▐execute▌const out = await tools/, terminal, 8_000);
    await runtime.waitForScreenText(/✓ execute_command \[description=Print the marker/, terminal, 8_000);
    await runtime.waitForScreenText(/→ \{"printed":true\}/, terminal, 8_000);
    await runtime.waitForScreenText(/log shell finished/, terminal, 8_000);
    runtime.printScreen('finished Code Mode call', terminal);

    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    if (requests.length !== 2) {
      throw new Error(`Expected the Code Mode runtime scenario to make 2 AIMock requests, received ${requests.length}`);
    }
    const serialized = JSON.stringify(requests);
    if (!serialized.includes('call_real_code_mode') || !serialized.includes('code-mode-e2e-marker')) {
      throw new Error('Expected the AIMock request flow to include the Code Mode call and the shell output');
    }
  },
};
