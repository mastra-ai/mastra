import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROVIDER_DEFAULT_MODELS } from '../../auth/storage.js';
import {
  getAvailableModePacks,
  getAvailableOmPacks,
  resolveAutoOMModelId,
  resolveProviderOMDefault,
  selectPreferredOMPack,
} from '../packs.js';
import type { ProviderAccess } from '../packs.js';

function providerAccess(overrides: Partial<ProviderAccess> = {}): ProviderAccess {
  return {
    anthropic: false,
    openai: false,
    cerebras: false,
    google: false,
    deepseek: false,
    'github-copilot': false,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getAvailableModePacks', () => {
  it('uses GPT-6.3 Astra for OpenAI build, GPT-6.1 Sol for plan and GPT-6 Luna for fast', () => {
    const packs = getAvailableModePacks({
      anthropic: false,
      openai: 'oauth',
      cerebras: false,
      google: false,
      deepseek: false,
      'github-copilot': false,
    });

    expect(packs.find(pack => pack.id === 'openai')?.models).toEqual({
      plan: 'openai/gpt-6.1-sol',
      build: 'openai/gpt-6.3-astra',
      fast: 'openai/gpt-6-luna',
    });
  });

  it('keeps the OpenAI OAuth post-login default aligned with the build model', () => {
    const packs = getAvailableModePacks({
      anthropic: false,
      openai: 'oauth',
      cerebras: false,
      google: false,
      deepseek: false,
      'github-copilot': false,
    });

    expect(PROVIDER_DEFAULT_MODELS['openai-codex']).toBe(packs.find(pack => pack.id === 'openai')?.models.build);
    expect(PROVIDER_DEFAULT_MODELS['openai-codex']).toBe('openai/gpt-6.3-astra');
  });

  it('exposes a GitHub Copilot pack with defaults for build, plan, and fast modes', () => {
    const packs = getAvailableModePacks({
      anthropic: false,
      openai: false,
      cerebras: false,
      google: false,
      deepseek: false,
      'github-copilot': 'oauth',
    });

    const pack = packs.find(p => p.id === 'github-copilot');
    expect(pack).toBeDefined();
    expect(pack?.models).toEqual({
      plan: 'github-copilot/gemini-2.5-pro',
      build: 'github-copilot/gpt-4.1',
      fast: 'github-copilot/grok-code-fast-1',
    });
  });

  it('keeps the GitHub Copilot OAuth post-login default aligned with the build model', () => {
    const packs = getAvailableModePacks({
      anthropic: false,
      openai: false,
      cerebras: false,
      google: false,
      deepseek: false,
      'github-copilot': 'oauth',
    });

    expect(PROVIDER_DEFAULT_MODELS['github-copilot']).toBe(
      packs.find(pack => pack.id === 'github-copilot')?.models.build,
    );
  });

  it('hides the GitHub Copilot pack when access is unavailable', () => {
    const packs = getAvailableModePacks({
      anthropic: false,
      openai: false,
      cerebras: false,
      google: false,
      deepseek: false,
      'github-copilot': false,
    });

    expect(packs.find(p => p.id === 'github-copilot')).toBeUndefined();
  });
});

describe('OM packs', () => {
  it.each([
    ['anthropic', 'anthropic', 'anthropic/claude-haiku-5-5'],
    ['openai-codex', 'openai', 'openai/gpt-6-luna'],
    ['openai', 'openai', 'openai/gpt-6-luna'],
    ['google', 'gemini', 'google/gemini-3.8-flash'],
  ])('maps %s to the %s OM pack', (providerId, packId, modelId) => {
    expect(resolveProviderOMDefault(providerId)).toMatchObject({ id: packId, modelId });
  });

  it('uses the selected provider model for unsupported providers', () => {
    expect(resolveProviderOMDefault('xai', 'xai/grok-4.5')).toMatchObject({
      id: 'custom',
      modelId: 'xai/grok-4.5',
    });
  });

  it.each([
    ['anthropic/claude-opus-4-8', 'anthropic/claude-haiku-5-5'],
    ['openai-codex/gpt-5.6-sol', 'openai/gpt-6-luna'],
    ['mastracode/google/gemini-3.1-pro-preview', 'google/gemini-3.8-flash'],
    ['deepseek/deepseek-v4-pro', 'deepseek/deepseek-flash'],
    ['mastra/openai/gpt-5.5', 'mastra/openai/gpt-6-luna'],
    ['custom-provider/custom-model', 'custom-provider/custom-model'],
    ['mastracode/custom-provider/custom-model', 'mastracode/custom-provider/custom-model'],
  ])('resolves auto from main model %s to %s', (mainModelId, expected) => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', '');
    expect(resolveAutoOMModelId(mainModelId)).toBe(expected);
  });

  it('prefers Mastra Code Gemini Flash for auto when a Google API key is set', () => {
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-key');
    expect(resolveAutoOMModelId('anthropic/claude-opus-4-8')).toBe('google/gemini-3.8-flash');
  });

  it('lists only reachable packs, labelled by how each provider is reached', () => {
    const packs = getAvailableOmPacks(providerAccess({ google: 'apikey', anthropic: 'oauth', deepseek: 'apikey' }));

    expect(packs).toEqual([
      { id: 'gemini', name: 'Gemini Flash', description: 'Via Google API key', modelId: 'google/gemini-3.8-flash' },
      {
        id: 'anthropic',
        name: 'Claude Haiku',
        description: 'Via Max subscription',
        modelId: 'anthropic/claude-haiku-5-5',
      },
      { id: 'deepseek', name: 'DeepSeek', description: 'Via DeepSeek API key', modelId: 'deepseek/deepseek-flash' },
      { id: 'custom', name: 'Custom', description: 'Choose any available model', modelId: '' },
    ]);
  });

  it('offers the custom pack even when no provider is reachable', () => {
    expect(getAvailableOmPacks(providerAccess())).toEqual([
      { id: 'custom', name: 'Custom', description: 'Choose any available model', modelId: '' },
    ]);
  });
});

describe('selectPreferredOMPack', () => {
  it('prefers the matching reachable provider over earlier packs', () => {
    const pack = selectPreferredOMPack(providerAccess({ anthropic: 'oauth', openai: 'oauth' }), 'openai-codex');

    expect(pack).toMatchObject({ id: 'openai', modelId: 'openai/gpt-6-luna' });
  });

  it('ignores a selected provider that is not reachable', () => {
    const pack = selectPreferredOMPack(providerAccess({ anthropic: 'oauth' }), 'openai-codex');

    expect(pack).toMatchObject({ id: 'anthropic', modelId: 'anthropic/claude-haiku-5-5' });
  });

  it('prefers OAuth access when no provider is selected', () => {
    const pack = selectPreferredOMPack(providerAccess({ google: 'apikey', anthropic: 'oauth' }));

    expect(pack).toMatchObject({ id: 'anthropic', modelId: 'anthropic/claude-haiku-5-5' });
  });

  it('falls back to the first reachable API-key pack', () => {
    const pack = selectPreferredOMPack(providerAccess({ google: 'apikey', deepseek: 'apikey' }));

    expect(pack).toMatchObject({ id: 'gemini', modelId: 'google/gemini-3.8-flash' });
  });
});
