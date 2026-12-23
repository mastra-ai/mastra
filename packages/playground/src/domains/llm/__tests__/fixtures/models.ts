import type { ListAgentsModelProvidersResponse } from '@mastra/client-js';

export const datedModels = {
  providers: [
    {
      id: 'openai',
      name: 'OpenAI',
      envVar: 'OPENAI_API_KEY',
      connected: true,
      models: ['custom-z', 'gpt-4.1', 'gpt-4o', 'gpt-5', 'custom-a'],
      modelReleaseDates: {
        'gpt-4.1': '2025-04-14',
        'gpt-4o': '2024-05-13',
        'gpt-5': '2025-08-07',
      },
    },
  ],
} satisfies ListAgentsModelProvidersResponse;

const openai = {
  id: 'openai',
  name: 'OpenAI',
  envVar: 'OPENAI_API_KEY',
  connected: true,
  models: ['gpt-5-mini'],
};

const gateway = (models: string[], connected = true) => ({
  id: 'mastra',
  name: 'Gateway',
  envVar: 'MASTRA_GATEWAY_API_KEY',
  connected,
  models,
});

/** The Mastra Gateway with its bundled catalog, and OpenAI. */
export const gatewayModels = {
  providers: [gateway(['anthropic/claude-haiku-5.5', 'openai/gpt-5-mini', 'openai/gpt-6-luna']), openai],
} satisfies ListAgentsModelProvidersResponse;

/** A live Gateway catalog without `openai/gpt-5-mini`. */
export const gatewayModelsWithoutGpt5Mini = {
  providers: [gateway(['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna']), openai],
} satisfies ListAgentsModelProvidersResponse;

/** The Gateway listed but without a key, as in a fresh local Studio. */
export const gatewayWithoutKey = {
  providers: [gateway(['openai/gpt-5-mini'], false), openai],
} satisfies ListAgentsModelProvidersResponse;

/** No Gateway at all (an older server). */
export const noGateway = { providers: [openai] } satisfies ListAgentsModelProvidersResponse;
