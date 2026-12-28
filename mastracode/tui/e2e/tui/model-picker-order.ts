import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PROVIDER_REGISTRY } from '@mastra/core/llm';
import type { ProviderConfig } from '@mastra/core/llm';

import { readMutableSettingsFixture } from './settings-fixture.js';
import type { McE2eScenario } from './types.js';

/**
 * Two deprecated OpenAI models. The bundled registry is regenerated several times a day, so they are looked up rather
 * than pinned. Neither is the start of a longer id, which would also show while it is typed.
 */
function deprecatedModels(): [string, string] {
  const openai: ProviderConfig = PROVIDER_REGISTRY.openai;
  const [first, second] = (openai.deprecatedModels ?? []).filter(
    id => !openai.models.some(other => other !== id && other.startsWith(id)),
  );
  if (!first || !second) throw new Error('Expected at least two deprecated OpenAI models in the bundled registry');
  return [`openai/${first}`, `openai/${second}`];
}

const escaped = (id: string) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const modelPickerOrderScenario = {
  name: 'model-picker-order',
  description: 'Lists the newest models first in /model and offers deprecated ones only when in use or typed in full.',
  testName: 'lists newest models first and finds a deprecated model by its full name',
  // /model only lists connected providers. The Mastra gateway would list the same OpenAI ids under its own prefix.
  env: () => ({ OPENAI_API_KEY: 'sk-e2e-model-order', MASTRA_GATEWAY_API_KEY: null }),
  prepare({ appDataDir }) {
    const settingsPath = join(appDataDir, 'settings.json');
    const settings = readMutableSettingsFixture(settingsPath);
    settings.onboarding = {
      ...settings.onboarding,
      completedAt: new Date(0).toISOString(),
      skippedAt: null,
      version: 1,
    };
    const [inUse] = deprecatedModels();
    settings.models = { ...settings.models, activeModelPackId: null, modeDefaults: { build: inUse } };
    settings.customModelPacks = [];
    settings.customProviders = [
      {
        name: 'Acme Order',
        url: 'http://127.0.0.1:43213/v1',
        apiKey: 'sk-e2e-model-order',
        models: ['nova-4', 'nova-5'],
      },
    ];
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  },
  async run({ terminal, runtime }) {
    const [inUse, typed] = deprecatedModels();
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Project:\s+mastra/i, terminal);

    // The deprecated model in use stays listed, first and marked as current.
    terminal.submit('/model');
    await runtime.waitForScreenText(/Select Model/i, terminal, 8_000);
    await runtime.waitForScreenText(new RegExp(`→ ${escaped(inUse)}\\s+✓`), terminal, 8_000);

    terminal.write('acme-order');
    await runtime.waitForScreenText(/→ acme-order\/nova-5\s[^\n]*\n[^\n]*?acme-order\/nova-4\s/, terminal, 8_000);
    for (const _ of 'acme-order') terminal.write('\x7f');

    // Any other deprecated model shows up only once its whole name is typed.
    terminal.write(typed.slice(0, -1));
    await runtime.waitForScreenText(new RegExp(`Use: ${escaped(typed.slice(0, -1))}(?!\\S)`), terminal, 8_000);
    if (terminal.serialize().view.includes(typed)) {
      throw new Error(`Expected the deprecated ${typed} to stay out of the list until it is typed in full`);
    }
    terminal.write(typed.slice(-1));
    await runtime.waitForScreenText(new RegExp(`→ ${escaped(typed)}(?!\\S)`), terminal, 8_000);
    if (terminal.serialize().view.includes(`Use: ${typed}`)) {
      throw new Error(`Expected ${typed} to come from the model list, not the free-form Use entry`);
    }
    terminal.write('\r');
    await runtime.waitForScreenTextAbsent(/Select Model/i, terminal, 8_000);

    terminal.submit('/model');
    await runtime.waitForScreenText(new RegExp(`→ ${escaped(typed)}\\s+✓`), terminal, 8_000);
    terminal.write('\x1b');
    await runtime.waitForScreenTextAbsent(/Select Model/i, terminal, 8_000);

    terminal.keyCtrlC();
  },
} satisfies McE2eScenario;
