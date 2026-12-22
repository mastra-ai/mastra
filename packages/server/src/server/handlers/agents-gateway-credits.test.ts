import type { Mastra } from '@mastra/core/mastra';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET_PROVIDERS_ROUTE } from './agents';

describe('providers: Mastra Gateway credits', () => {
  it("adds the gateway's credits and add-credits page to the Mastra Gateway provider only, without the balance", async () => {
    const credits = {
      outOfCredits: true,
      remainingUsd: 0,
      byok: false,
      topUpUrl: 'https://projects.mastra.ai/add-credits/org_1',
    };
    const gateway = {
      id: 'mastra',
      fetchProviders: async () => ({
        mastra: {
          name: 'Gateway',
          models: ['openai/gpt-5-mini'],
          apiKeyEnvVar: 'MASTRA_GATEWAY_API_KEY',
          gateway: 'mastra',
        },
      }),
      fetchCredits: async () => credits,
    };
    const mastra = { listGateways: () => ({ mastra: gateway }) } as unknown as Mastra;

    const result = await GET_PROVIDERS_ROUTE.handler({ mastra } as never);

    expect(result.providers.find(provider => provider.id === 'mastra')?.credits).toEqual({
      outOfCredits: true,
      topUpUrl: 'https://projects.mastra.ai/add-credits/org_1',
    });
    expect(result.providers.filter(provider => provider.credits)).toHaveLength(1);
  });

  it("lists the Mastra Gateway without credits when the gateway can't say", async () => {
    const gateway = {
      id: 'mastra',
      fetchProviders: async () => ({
        mastra: { name: 'Gateway', models: [], apiKeyEnvVar: 'MASTRA_GATEWAY_API_KEY', gateway: 'mastra' },
      }),
      fetchCredits: async () => undefined,
    };
    const mastra = { listGateways: () => ({ mastra: gateway }) } as unknown as Mastra;

    const result = await GET_PROVIDERS_ROUTE.handler({ mastra } as never);

    expect(result.providers.find(provider => provider.id === 'mastra')).not.toHaveProperty('credits');
  });

  describe('when the gateway is slow to answer', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('answers with the providers after a short wait, without credits', async () => {
      vi.useFakeTimers();
      const gateway = {
        id: 'mastra',
        fetchProviders: async () => ({
          mastra: { name: 'Gateway', models: [], apiKeyEnvVar: 'MASTRA_GATEWAY_API_KEY', gateway: 'mastra' },
        }),
        fetchCredits: () => new Promise(() => {}),
      };
      const mastra = { listGateways: () => ({ mastra: gateway }) } as unknown as Mastra;

      const pending = GET_PROVIDERS_ROUTE.handler({ mastra } as never);
      await vi.advanceTimersByTimeAsync(1_500);
      const result = await pending;

      expect(result.providers.find(provider => provider.id === 'mastra')).not.toHaveProperty('credits');
    });
  });
});
