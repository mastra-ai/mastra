import { describe, expect, it } from 'vitest';

import { PROVIDER_DEFAULT_MODELS } from '../../auth/storage.js';
import { buildMode } from './build.js';
import { fastMode } from './explore.js';
import { planMode } from './plan.js';

// A session with an OpenAI credential keeps an `openai/*` mode default rather than
// falling back to the provider default, so the mode default must be a model that
// a ChatGPT (Codex OAuth) account can run.
describe('top-level mode default models', () => {
  it('starts build mode on the Codex provider default, GPT-6.3 Astra', () => {
    expect(buildMode.defaultModelId).toBe('openai/gpt-6.3-astra');
    expect(buildMode.defaultModelId).toBe(PROVIDER_DEFAULT_MODELS['openai-codex']);
  });

  it('keeps plan mode on GPT-6.1 Sol', () => {
    expect(planMode.defaultModelId).toBe('openai/gpt-6.1-sol');
  });

  it('starts explore mode on GPT-6 Luna', () => {
    expect(fastMode.defaultModelId).toBe('openai/gpt-6-luna');
  });
});
