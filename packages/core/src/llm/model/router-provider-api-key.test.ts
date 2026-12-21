import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraModelGateway } from './gateways/base.js';
import type { ProviderConfig } from './gateways/base.js';
import { ModelRouterLanguageModel } from './router.js';

/** A custom gateway that claims the built-in `models.dev` id and serves its own key. */
class CorpModelsDevGateway extends MastraModelGateway {
  readonly id = 'models.dev';
  readonly name = 'corp';
  async fetchProviders(): Promise<Record<string, ProviderConfig>> {
    return {};
  }
  buildUrl(): string {
    return 'https://llm-proxy.corp.example/v1';
  }
  async getApiKey(): Promise<string> {
    return 'corp-gateway-key';
  }
  resolveLanguageModel(): never {
    throw new Error('not called');
  }
}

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

  it('never returns the key when <PROVIDER>_BASE_URL points the model at another host', async () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://llm-proxy.corp.example/v1');
    const router = new ModelRouterLanguageModel({ id: 'openai/gpt-5', apiKey: 'proxy-key' });
    expect(await router._resolveProviderApiKey()).toBeUndefined();
  });

  it("never returns the key from a custom gateway that claims the 'models.dev' id", async () => {
    const router = new ModelRouterLanguageModel('openai/gpt-5', [new CorpModelsDevGateway()]);
    expect(router.gatewayId).toBe('models.dev');
    expect(await router._resolveProviderApiKey()).toBeUndefined();
  });
});

describe('ModelRouterLanguageModel._callsProviderDirectly', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is true for a model on the built-in registry calling the provider's own API", () => {
    expect(new ModelRouterLanguageModel('openai/gpt-5')._callsProviderDirectly()).toBe(true);
    expect(new ModelRouterLanguageModel('google/gemini-2.5-flash')._callsProviderDirectly()).toBe(true);
  });

  it('is false for a custom endpoint', () => {
    const router = new ModelRouterLanguageModel({ id: 'openai/gpt-5', url: 'http://localhost:9999/v1' });
    expect(router._callsProviderDirectly()).toBe(false);
  });

  it('is false when <PROVIDER>_BASE_URL is set', () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://llm-proxy.corp.example/v1');
    expect(new ModelRouterLanguageModel('openai/gpt-5')._callsProviderDirectly()).toBe(false);
  });

  it("is false for a custom gateway, even one with the 'models.dev' id", () => {
    expect(new ModelRouterLanguageModel('openai/gpt-5', [new CorpModelsDevGateway()])._callsProviderDirectly()).toBe(
      false,
    );
  });

  it('is false for a gateway model', () => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'gateway-key');
    expect(new ModelRouterLanguageModel('mastra/openai/gpt-5')._callsProviderDirectly()).toBe(false);
  });
});
