import type { BuilderSettingsResponse, ListAgentsModelProvidersResponse } from '@mastra/client-js';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { useDefaultModel } from '../hooks/use-default-model';
import { gatewayModels, gatewayModelsWithoutGpt5Mini, gatewayWithoutKey, noGateway } from './fixtures/models';
import { buildBuilderSettings } from '@/domains/agent-builder/hooks/__tests__/fixtures/builder-settings';
import { server } from '@/test/msw-server';
import { makeWrapper, TEST_BASE_URL } from '@/test/render';

const noPolicy = buildBuilderSettings({ enabled: false, modelPolicy: { active: false } });

const serve = (providers: ListAgentsModelProvidersResponse, settings: BuilderSettingsResponse = noPolicy) =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/agents/providers`, () => HttpResponse.json(providers)),
    http.get(`${TEST_BASE_URL}/api/editor/builder/settings`, () => HttpResponse.json(settings)),
  );

describe('useDefaultModel', () => {
  it.each([
    ['a cheap Gateway model', gatewayModels, { provider: 'mastra', modelId: 'openai/gpt-5-mini' }],
    [
      'the next Gateway model the catalog has',
      gatewayModelsWithoutGpt5Mini,
      { provider: 'mastra', modelId: 'openai/gpt-6-luna' },
    ],
    [
      'the Gateway model even without its key, so the notice explains it',
      gatewayWithoutKey,
      { provider: 'mastra', modelId: 'openai/gpt-5-mini' },
    ],
  ])('preselects %s', async (_, providers, expected) => {
    serve(providers);
    const { result } = renderHook(() => useDefaultModel(), { wrapper: makeWrapper().wrapper });
    await waitFor(() => expect(result.current).toEqual(expected));
  });

  it("prefers the admin's default model over the Gateway", async () => {
    serve(
      gatewayModels,
      buildBuilderSettings({
        modelPolicy: { active: true, default: { provider: 'openai', modelId: 'gpt-5-mini' } },
      }),
    );
    const { result } = renderHook(() => useDefaultModel(), { wrapper: makeWrapper().wrapper });
    await waitFor(() => expect(result.current).toEqual({ provider: 'openai', modelId: 'gpt-5-mini' }));
  });

  it.each([
    [
      'the admin policy only allows other models',
      gatewayModels,
      buildBuilderSettings({ modelPolicy: { active: true, allowed: [{ provider: 'openai', modelId: 'gpt-5-mini' }] } }),
    ],
    ['there is no Gateway', noGateway, noPolicy],
  ])('leaves the model empty when %s', async (_, providers, settings) => {
    serve(providers, settings);
    const { wrapper, queryClient } = makeWrapper();
    const { result } = renderHook(() => useDefaultModel(), { wrapper });
    await waitFor(() =>
      expect(queryClient.getQueryCache().findAll({ predicate: q => q.state.status === 'success' })).toHaveLength(2),
    );
    expect(result.current).toBeUndefined();
  });
});
