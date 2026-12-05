import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRouterLanguageModel } from './router.js';

describe('ModelRouterLanguageModel._resolveProviderApiKey', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the explicit apiKey the model calls its provider with', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-openai');
    const router = new ModelRouterLanguageModel({ id: 'openai/gpt-5', apiKey: 'explicit-openai' });
    expect(await router._resolveProviderApiKey()).toBe('explicit-openai');
  });

  it("returns the provider's env key when no apiKey is configured", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic');
    const router = new ModelRouterLanguageModel('anthropic/claude-sonnet-4-5');
    expect(await router._resolveProviderApiKey()).toBe('env-anthropic');
  });

  it('returns undefined when the model has no key', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const router = new ModelRouterLanguageModel('openai/gpt-5');
    expect(await router._resolveProviderApiKey()).toBeUndefined();
  });

  it('never returns the key for a custom endpoint', async () => {
    const router = new ModelRouterLanguageModel({
      id: 'openai/gpt-5',
      url: 'http://localhost:9999/v1',
      apiKey: 'custom-endpoint-key',
    });
    expect(await router._resolveProviderApiKey()).toBeUndefined();
  });

  it('never returns the key for a model served by a gateway other than the direct provider', async () => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'gateway-key');
    const router = new ModelRouterLanguageModel({ id: 'mastra/openai/gpt-5', apiKey: 'gateway-key' });
    expect(await router._resolveProviderApiKey()).toBeUndefined();
  });
});
