import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import type { OMConfigInfo } from '../../../../../api/types';
import type { AvailableModelOption } from '../../../../../hooks/useAvailableModels';
import { OMSection } from '../OMSection';

const OM_URL = `${TEST_BASE_URL}/web/config/om`;

const models: AvailableModelOption[] = [
  { id: 'openai/observer-x', provider: 'openai', modelName: 'observer-x', hasApiKey: true },
  { id: 'openai/reflector-x', provider: 'openai', modelName: 'reflector-x', hasApiKey: true },
];

/** A role's model picker. Its name reads the role and the model it runs on, e.g. "Observer model: Auto (GPT-5.4 Mini)". */
function modelPicker(role: 'Observer' | 'Reflector') {
  return screen.getByRole('button', { name: new RegExp(`^${role} model: `) });
}

async function pickOption(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement, name: string | RegExp) {
  await user.click(trigger);
  await user.click(await screen.findByRole('option', { name }));
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
}

const baseConfig: OMConfigInfo = {
  observer: {
    model: 'openai/observer-x',
    effectiveModelId: 'openai/observer-x',
    effectiveModelSource: 'explicit',
    providerStatus: 'available',
  },
  reflector: {
    model: 'openai/reflector-x',
    effectiveModelId: 'openai/reflector-x',
    effectiveModelSource: 'explicit',
    providerStatus: 'available',
  },
  observerModelId: 'openai/observer-x',
  reflectorModelId: 'openai/reflector-x',
  observationThreshold: 1000,
  reflectionThreshold: 2000,
  observeAttachments: 'auto',
};

describe('OMSection', () => {
  it('loads persisted settings without an active chat session', async () => {
    let requested = false;
    server.use(
      http.get(OM_URL, ({ request }) => {
        requested = true;
        expect(new URL(request.url).search).toBe('');
        return HttpResponse.json({ config: baseConfig });
      }),
    );

    renderWithProviders(<OMSection models={models} />);

    expect(await screen.findByDisplayValue('1,000')).toBeInTheDocument();
    expect(screen.queryByText('Model credentials required')).not.toBeInTheDocument();
    expect(requested).toBe(true);
  });

  it('keeps OM enabled and warns when a configured model is unavailable', async () => {
    server.use(
      http.get(OM_URL, () =>
        HttpResponse.json({
          config: {
            ...baseConfig,
            reflector: {
              model: 'google/gemini-3.5-flash',
              effectiveModelId: 'google/gemini-3.5-flash',
              effectiveModelSource: 'explicit',
              providerStatus: 'unavailable',
            },
            reflectorModelId: 'google/gemini-3.5-flash',
          },
        }),
      ),
    );

    renderWithProviders(<OMSection models={models} />);

    expect(await screen.findByText('Model credentials required')).toBeInTheDocument();
    expect(screen.getByText(/model calls may fail until credentials are configured/)).toBeInTheDocument();
    expect(screen.queryByText('Enabled')).not.toBeInTheDocument();
    // A configured model that is no longer in the catalog still shows, by name.
    expect(modelPicker('Observer')).toHaveAccessibleName('Observer model: Observer X');
    expect(modelPicker('Reflector')).toHaveAccessibleName('Reflector model: Gemini 3.5 Flash');
  });

  it('displays auto intent with its effective model and resets one role independently', async () => {
    let requestBody: unknown;
    const autoConfig: OMConfigInfo = {
      ...baseConfig,
      observer: {
        model: 'auto',
        effectiveModelId: 'openai/gpt-5.4-mini',
        effectiveModelSource: 'configured-default',
        providerStatus: 'available',
      },
      observerModelId: 'openai/gpt-5.4-mini',
    };
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: autoConfig })),
      http.put(`${OM_URL}/reflector/model`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          ok: true,
          config: {
            ...autoConfig,
            reflector: {
              model: 'auto',
              effectiveModelId: 'openai/gpt-5.4-mini',
              effectiveModelSource: 'configured-default',
              providerStatus: 'available',
            },
            reflectorModelId: 'openai/gpt-5.4-mini',
          },
        });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    await screen.findByDisplayValue('1,000');
    expect(modelPicker('Observer')).toHaveAccessibleName('Observer model: Auto (GPT-5.4 Mini)');
    expect(modelPicker('Reflector')).toHaveAccessibleName('Reflector model: Reflector X');

    // A role already on Auto has nothing to go back to.
    await user.click(modelPicker('Observer'));
    await screen.findByRole('listbox');
    expect(screen.queryByRole('option', { name: 'Use Auto' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());

    await pickOption(user, modelPicker('Reflector'), 'Use Auto');

    await waitFor(() => expect(requestBody).toEqual({ modelId: 'auto' }));
    await waitFor(() => expect(modelPicker('Reflector')).toHaveAccessibleName('Reflector model: Auto (GPT-5.4 Mini)'));
    expect(modelPicker('Observer')).toHaveAccessibleName('Observer model: Auto (GPT-5.4 Mini)');
  });

  it('finds a model by its provider and raw id as well as its name', async () => {
    server.use(http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })));

    const user = userEvent.setup();
    renderWithProviders(
      <OMSection
        models={[
          ...models,
          { id: 'anthropic/claude-haiku-4-5', provider: 'anthropic', modelName: 'claude-haiku-4-5', hasApiKey: true },
        ]}
      />,
    );

    await screen.findByDisplayValue('1,000');
    await user.click(modelPicker('Observer'));
    const search = await screen.findByPlaceholderText('Search models');
    await user.type(search, 'anthropic');
    await waitFor(() =>
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Claude Haiku 4.5']),
    );

    await user.clear(search);
    await user.type(search, 'claude-haiku');
    expect(await screen.findByRole('option', { name: 'Claude Haiku 4.5' })).toBeInTheDocument();
  });

  it('saves a typed provider/model ID that is not in the catalog', async () => {
    let requestBody: unknown;
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/observer/model`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          ok: true,
          config: {
            ...baseConfig,
            observer: { model: 'acme/reasoner-2', effectiveModelId: 'acme/reasoner-2', providerStatus: 'available' },
            observerModelId: 'acme/reasoner-2',
          },
        });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    await screen.findByDisplayValue('1,000');
    await user.click(modelPicker('Observer'));
    await user.type(await screen.findByPlaceholderText('Search models'), 'acme/reasoner-2');
    await waitFor(() =>
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Use acme/reasoner-2']),
    );
    await user.click(screen.getByRole('option', { name: 'Use acme/reasoner-2' }));

    await waitFor(() => expect(requestBody).toEqual({ modelId: 'acme/reasoner-2' }));
    // Not in the catalog, it still shows as picked, by name.
    await waitFor(() => expect(modelPicker('Observer')).toHaveAccessibleName('Observer model: Reasoner 2'));
  });

  it('loads the observer, reflector, thresholds, and attachment setting', async () => {
    server.use(
      http.get(OM_URL, async () => {
        await delay(50);
        return HttpResponse.json({ config: baseConfig });
      }),
    );

    renderWithProviders(<OMSection models={models} />);

    expect(await screen.findByRole('status', { name: 'Loading observational-memory settings' })).toBeInTheDocument();
    expect(await screen.findByDisplayValue('1,000')).toBeInTheDocument();
    expect(screen.getByDisplayValue('2,000')).toBeInTheDocument();
    expect(modelPicker('Observer')).toHaveAccessibleName('Observer model: Observer X');
    expect(modelPicker('Reflector')).toHaveAccessibleName('Reflector model: Reflector X');
    expect(screen.getByRole('radio', { name: 'Auto' })).toHaveAttribute('aria-checked', 'true');
  });

  it('updates an observation threshold and reflects the server response', async () => {
    let requestBody: unknown;
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/thresholds`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({ ok: true, config: { ...baseConfig, observationThreshold: 5000 } });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    const input = await screen.findByRole('textbox', { name: 'Observe after' });
    expect(input).toHaveValue('1,000');
    await user.clear(input);
    await user.type(input, '5000');
    await user.tab();

    await waitFor(() => expect(requestBody).toEqual({ observationThreshold: 5000 }));
    expect(await screen.findByDisplayValue('5,000')).toBeInTheDocument();
  });

  it('steps a threshold by a thousand tokens and saves when the stepper is released', async () => {
    const requests: unknown[] = [];
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/thresholds`, async ({ request }) => {
        const body = (await request.json()) as { reflectionThreshold: number };
        requests.push(body);
        return HttpResponse.json({ ok: true, config: { ...baseConfig, ...body } });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    const input = await screen.findByRole('textbox', { name: 'Reflect after' });
    expect(input).toHaveValue('2,000');
    const row = input.closest<HTMLElement>('[data-slot=input-number-group]');
    if (!row) throw new Error('Expected the threshold stepper group');
    await user.click(within(row).getByRole('button', { name: 'Increase' }));

    await waitFor(() => expect(requests).toEqual([{ reflectionThreshold: 3000 }]));
    await waitFor(() => expect(input).toHaveValue('3,000'));
  });

  it('keeps what is being typed when an earlier save lands, then saves it', async () => {
    const requests: unknown[] = [];
    let releaseFirstSave: () => void = () => {};
    const firstSaveHeld = new Promise<void>(resolve => {
      releaseFirstSave = resolve;
    });
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/thresholds`, async ({ request }) => {
        const body = (await request.json()) as { observationThreshold: number };
        requests.push(body);
        if (requests.length === 1) await firstSaveHeld;
        return HttpResponse.json({ ok: true, config: { ...baseConfig, ...body } });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    const input = await screen.findByRole('textbox', { name: 'Observe after' });
    await user.clear(input);
    await user.type(input, '2000');
    await user.tab();
    await waitFor(() => expect(requests).toEqual([{ observationThreshold: 2000 }]));

    // Back in the field before the first save has answered.
    await user.clear(input);
    await user.type(input, '3000');
    // The model pickers lock while any save is pending, so their unlocking marks the first save landing.
    expect(modelPicker('Observer')).toBeDisabled();
    releaseFirstSave();
    await waitFor(() => expect(modelPicker('Observer')).toBeEnabled());
    expect(input).toHaveValue('3000');

    await user.click(document.body);
    await waitFor(() => expect(requests).toEqual([{ observationThreshold: 2000 }, { observationThreshold: 3000 }]));
    await waitFor(() => expect(input).toHaveValue('3,000'));
  });

  it('keeps the saved threshold when the field is cleared', async () => {
    let requested = false;
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/thresholds`, () => {
        requested = true;
        return HttpResponse.json({ ok: true, config: baseConfig });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    const input = await screen.findByRole('textbox', { name: 'Observe after' });
    await user.clear(input);
    await user.tab();

    await waitFor(() => expect(input).toHaveValue('1,000'));
    expect(requested).toBe(false);
  });

  it('updates the observer model', async () => {
    let requestBody: unknown;
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/observer/model`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          ok: true,
          config: {
            ...baseConfig,
            observer: {
              model: 'openai/reflector-x',
              effectiveModelId: 'openai/reflector-x',
              providerStatus: 'available',
            },
            observerModelId: 'openai/reflector-x',
          },
        });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    await screen.findByDisplayValue('1,000');
    expect(modelPicker('Observer')).toHaveAccessibleName('Observer model: Observer X');
    await pickOption(user, modelPicker('Observer'), 'Reflector X');

    await waitFor(() => expect(requestBody).toEqual({ modelId: 'openai/reflector-x' }));
  });

  it('updates attachment observation', async () => {
    let requestBody: unknown;
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: baseConfig })),
      http.put(`${OM_URL}/observe-attachments`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({ ok: true, config: { ...baseConfig, observeAttachments: true } });
      }),
    );

    const user = userEvent.setup();
    renderWithProviders(<OMSection models={models} />);

    await screen.findByDisplayValue('1,000');
    await user.click(screen.getByRole('radio', { name: 'On' }));

    await waitFor(() => expect(requestBody).toEqual({ value: true }));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'On' })).toHaveAttribute('aria-checked', 'true'));
  });

  it('keeps the attachment setting when the Attachments label is clicked', async () => {
    let attachmentWrites = 0;
    server.use(
      http.get(OM_URL, () => HttpResponse.json({ config: { ...baseConfig, observeAttachments: false } })),
      http.put(`${OM_URL}/observe-attachments`, () => {
        attachmentWrites += 1;
        return HttpResponse.json({ ok: true, config: { ...baseConfig, observeAttachments: 'auto' } });
      }),
    );

    const user = userEvent.setup();
    const { client } = renderWithProviders(<OMSection models={models} />);

    await screen.findByDisplayValue('1,000');
    await user.click(screen.getByText('Attachments'));
    await waitForMutationsIdle(client);

    expect(attachmentWrites).toBe(0);
    expect(screen.getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true');
  });
});
