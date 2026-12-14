import type { ListAgentsModelProvidersResponse } from '@mastra/client-js';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { ModelField } from '../components/model-field';
import type { ModelFieldValue } from '../components/model-field';
import { buildBuilderSettings } from '@/domains/agent-builder/hooks/__tests__/fixtures/builder-settings';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

/** OpenAI, and a provider a custom gateway serves: the registry lists it as `acme/custom`, agents save `custom`. */
const providers = {
  providers: [
    { id: 'openai', name: 'OpenAI', envVar: 'OPENAI_API_KEY', connected: true, models: ['gpt-5-mini'] },
    { id: 'acme/custom', name: 'Custom', envVar: 'ACME_API_KEY', connected: true, models: ['custom-large'] },
  ],
} satisfies ListAgentsModelProvidersResponse;

function renderField(props: { value: ModelFieldValue; defaultModel?: ModelFieldValue; readOnly?: boolean }) {
  server.use(
    http.get(`${TEST_BASE_URL}/api/agents/providers`, () => HttpResponse.json(providers)),
    http.get(`${TEST_BASE_URL}/api/editor/builder/settings`, () =>
      HttpResponse.json(buildBuilderSettings({ enabled: false, modelPolicy: { active: false } })),
    ),
  );
  const changes: ModelFieldValue[] = [];
  renderWithProviders(<ModelField {...props} onValueChange={next => changes.push(next)} />);
  return changes;
}

const trigger = () => screen.findByRole('button', { name: /^Model:/ });

/** Opens the field, switches to the provider under the list, and picks the model by the id it's saved as. */
async function pick(provider: string, modelId: string) {
  fireEvent.click(await trigger());
  fireEvent.click(await screen.findByRole('button', { name: /^Provider/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(provider) }));
  fireEvent.change(await screen.findByPlaceholderText('Search models'), { target: { value: modelId } });
  const option = (await screen.findAllByRole('option')).find(candidate =>
    candidate.getAttribute('title')?.endsWith(`/${modelId}`),
  );
  if (!option) throw new Error(`No ${modelId} option`);
  fireEvent.click(option);
}

describe('ModelField', () => {
  it('saves a gateway-served model the way the agent spells its provider', async () => {
    const changes = renderField({
      value: { provider: 'openai', model: 'gpt-5-mini' },
      defaultModel: { provider: 'custom', model: 'custom-large' },
    });
    await waitFor(async () => expect((await trigger()).hasAttribute('disabled')).toBe(false));

    await pick('Custom', 'custom-large');

    expect(changes).toEqual([{ provider: 'custom', model: 'custom-large' }]);
  });

  it("can't be changed while read-only", async () => {
    const changes = renderField({ value: { provider: 'openai', model: 'gpt-5-mini' }, readOnly: true });
    const field = await screen.findByRole('button', { name: /Read-only/ });

    fireEvent.click(field);
    fireEvent.keyDown(field, { key: 'Enter' });

    expect(field.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByPlaceholderText('Search models')).toBeNull();
    expect(changes).toEqual([]);
  });
});
