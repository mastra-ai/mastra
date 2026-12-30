import type { ListAgentsModelProvidersResponse } from '@mastra/client-js';

export const openAiProviders = {
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      envVar: 'OPENAI_API_KEY',
      connected: true,
      models: ['gpt-4o-mini', 'gpt-5'],
    },
  ],
} satisfies ListAgentsModelProvidersResponse;

export const gatewayProviders = {
  providers: [
    {
      id: 'acme/custom',
      name: 'Custom',
      envVar: 'ACME_API_KEY',
      connected: true,
      models: ['custom-small', 'custom-large'],
    },
  ],
} satisfies ListAgentsModelProvidersResponse;

/** No key for Anthropic, which the agent runs on, nor for the Mastra Gateway; OpenAI has one. */
export const missingKeyProviders = {
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      envVar: 'OPENAI_API_KEY',
      connected: true,
      models: ['gpt-5'],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      envVar: 'ANTHROPIC_API_KEY',
      connected: false,
      models: ['claude-sonnet-4-5'],
    },
    {
      id: 'mastra',
      name: 'Gateway',
      envVar: 'MASTRA_GATEWAY_API_KEY',
      connected: false,
      models: ['openai/gpt-5-mini'],
    },
  ],
} satisfies ListAgentsModelProvidersResponse;

/** Google reads either of two variables; the agent runs on it without either set. */
export const severalKeysProviders = {
  providers: [
    {
      id: 'google',
      name: 'Google',
      envVar: ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
      connected: false,
      models: ['gemini-2.5-flash'],
    },
  ],
} satisfies ListAgentsModelProvidersResponse;

const gatewayWithCredits = (credits: { outOfCredits: boolean; topUpUrl?: string }) =>
  ({
    providers: [
      {
        id: 'mastra',
        name: 'Gateway',
        envVar: 'MASTRA_GATEWAY_API_KEY',
        connected: true,
        models: ['openai/gpt-5-mini'],
        credits,
      },
    ],
  }) satisfies ListAgentsModelProvidersResponse;

/** The Gateway's key works, but the gateway has no credits left for it, and links its organization's add-credits page. */
export const gatewayOutOfCreditsProviders = gatewayWithCredits({
  outOfCredits: true,
  topUpUrl: 'https://projects.mastra.ai/add-credits/org_1',
});

/** At $0, but the key runs on the organization's own provider keys, so the gateway still serves it. */
export const gatewayByokAtZeroProviders = gatewayWithCredits({ outOfCredits: false });
