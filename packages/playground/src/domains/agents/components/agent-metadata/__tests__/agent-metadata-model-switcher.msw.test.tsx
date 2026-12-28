import type { UpdateModelParams } from '@mastra/client-js';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { AgentMetadataModelSwitcher } from '../agent-metadata-model-switcher';
import { buildBuilderSettings } from '@/domains/agent-builder/hooks/__tests__/fixtures/builder-settings';
import { gatewayModels } from '@/domains/llm/__tests__/fixtures/models';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const modelTrigger = () => screen.findByRole('button', { name: /^Model:/ });

function renderSwitcher({ fail = false } = {}) {
  server.use(
    http.get(`${TEST_BASE_URL}/api/agents/providers`, () => HttpResponse.json(gatewayModels)),
    http.get(`${TEST_BASE_URL}/api/editor/builder/models/available`, () => HttpResponse.json(gatewayModels)),
    http.get(`${TEST_BASE_URL}/api/editor/builder/settings`, () =>
      HttpResponse.json(buildBuilderSettings({ enabled: false, modelPolicy: { active: false } })),
    ),
  );
  const saved: UpdateModelParams[] = [];
  let resets = 0;
  const switcher = (agent: { provider: string; model: string }) => (
    <AgentMetadataModelSwitcher
      defaultProvider={agent.provider}
      defaultModel={agent.model}
      updateModel={async params => {
        saved.push(params);
        if (fail) throw new Error('Save failed');
        return { message: 'Model updated' };
      }}
      resetModel={async () => {
        resets += 1;
        return { message: 'Model reset' };
      }}
    />
  );
  const { rerender } = renderWithProviders(switcher({ provider: 'openai', model: 'gpt-5-mini' }));
  // The agent fetched again, with whatever model it now has.
  const refetched = (agent: { provider: string; model: string }) => rerender(switcher(agent));
  return { saved, resets: () => resets, refetched };
}

/** Opens the field, switches to Mastra Gateway under the list, and picks the model by its id. */
async function pick(modelId: string) {
  fireEvent.click(await modelTrigger());
  fireEvent.click(await screen.findByRole('button', { name: /^Provider/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /Mastra Gateway/ }));
  fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: modelId } });
  const options = await screen.findAllByRole('option');
  const option = options.find(candidate => candidate.getAttribute('title') === modelId);
  if (!option) throw new Error(`No ${modelId} option`);
  fireEvent.click(option);
}

describe('AgentMetadataModelSwitcher', () => {
  it('saves a picked model with its provider in one step', async () => {
    const { saved, refetched } = renderSwitcher();
    await waitFor(async () => expect((await modelTrigger()).title).toBe('openai/gpt-5-mini'));

    await pick('anthropic/claude-haiku-5.5');

    await waitFor(() => expect(saved).toEqual([{ provider: 'mastra', modelId: 'anthropic/claude-haiku-5.5' }]));
    refetched({ provider: 'mastra', model: 'anthropic/claude-haiku-5.5' });
    expect((await modelTrigger()).title).toBe('mastra/anthropic/claude-haiku-5.5');
  });

  it('goes back to the saved model when the save fails', async () => {
    renderSwitcher({ fail: true });
    await waitFor(async () => expect((await modelTrigger()).title).toBe('openai/gpt-5-mini'));

    await pick('anthropic/claude-haiku-5.5');

    await waitFor(async () => expect((await modelTrigger()).title).toBe('openai/gpt-5-mini'));
  });

  it('resets to the original model from the list', async () => {
    const { resets } = renderSwitcher();
    await waitFor(async () => expect((await modelTrigger()).title).toBe('openai/gpt-5-mini'));
    fireEvent.click(await modelTrigger());
    fireEvent.click(await screen.findByRole('option', { name: 'Reset to the original model' }));

    await waitFor(() => expect(resets()).toBe(1));
  });

  it("shows the agent's model once it comes back with another one", async () => {
    const { saved, refetched } = renderSwitcher();
    await waitFor(async () => expect((await modelTrigger()).title).toBe('openai/gpt-5-mini'));

    await pick('anthropic/claude-haiku-5.5');
    await waitFor(() => expect(saved).toHaveLength(1));
    // Changed again elsewhere before this pick's refetch landed, while the field has keyboard focus.
    const field = await modelTrigger();
    field.focus();
    refetched({ provider: 'mastra', model: 'openai/gpt-6-luna' });

    await waitFor(async () => expect((await modelTrigger()).title).toBe('mastra/openai/gpt-6-luna'));
    // And back to the model it had before the pick: the old pick stays gone.
    refetched({ provider: 'openai', model: 'gpt-5-mini' });
    await waitFor(async () => expect((await modelTrigger()).title).toBe('openai/gpt-5-mini'));
    // The field is the same element throughout: focus stays put.
    expect(document.activeElement).toBe(field);
  });
});
