import { act, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { ScorerCreateContent } from '../scorer-create-content';
import { useScorerEditForm } from '../scorer-edit-page/use-scorer-edit-form';
import { buildBuilderSettings } from '@/domains/agent-builder/hooks/__tests__/fixtures/builder-settings';
import { useDefaultModel } from '@/domains/llm';
import { gatewayModels } from '@/domains/llm/__tests__/fixtures/models';
import { server } from '@/test/msw-server';
import { renderHookWithProviders, renderWithProviders, TEST_BASE_URL } from '@/test/render';

const noPolicy = buildBuilderSettings({ enabled: false, modelPolicy: { active: false } });

const providerField = () => screen.findByRole('combobox', { name: /provider/i });
const modelField = () => screen.getByRole('combobox', { name: /model/i });

describe('ScorerCreateContent', () => {
  it('starts a new LLM judge on a Mastra Gateway model', async () => {
    server.use(
      http.get(`${TEST_BASE_URL}/api/agents/providers`, () => HttpResponse.json(gatewayModels)),
      http.get(`${TEST_BASE_URL}/api/editor/builder/models/available`, () => HttpResponse.json(gatewayModels)),
      http.get(`${TEST_BASE_URL}/api/editor/builder/settings`, () => HttpResponse.json(noPolicy)),
    );
    renderWithProviders(<ScorerCreateContent />, { router: true });

    await waitFor(async () => expect(await providerField()).toHaveProperty('value', 'Gateway'));
    expect(modelField()).toHaveProperty('value', 'openai/gpt-5-mini');
  });

  it("doesn't fill a model in after a provider was picked before the default arrived", async () => {
    let releaseSettings = () => {};
    const settingsHeld = new Promise<void>(resolve => (releaseSettings = resolve));
    server.use(
      http.get(`${TEST_BASE_URL}/api/agents/providers`, () => HttpResponse.json(gatewayModels)),
      http.get(`${TEST_BASE_URL}/api/editor/builder/models/available`, () => HttpResponse.json(gatewayModels)),
      http.get(`${TEST_BASE_URL}/api/editor/builder/settings`, async () => {
        await settingsHeld;
        return HttpResponse.json(noPolicy);
      }),
    );
    // The create page's form: its default model comes in once the providers and the builder settings load.
    const { result, queryClient } = renderHookWithProviders(() => {
      const defaultModel = useDefaultModel();
      return useScorerEditForm({
        defaultModel: defaultModel && { provider: defaultModel.provider, name: defaultModel.modelId },
      });
    });
    await waitFor(() => expect(queryClient.getQueryState(['llm-providers'])?.status).toBe('success'));

    // As the provider field does: a new provider clears the model.
    act(() => {
      result.current.form.setValue('model.name', '', { shouldDirty: true });
      result.current.form.setValue('model.provider', 'openai', { shouldDirty: true });
    });
    releaseSettings();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await act(async () => {});

    expect(result.current.form.getValues('model')).toEqual({ provider: 'openai', name: '' });
  });
});
