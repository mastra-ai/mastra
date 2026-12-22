import { DEFAULT_THINKING_LEVEL } from '@mastra/factory/default-thinking-level';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../../../e2e/ui/render';
import type { FactoryModelScope } from '../../../../../workspaces/services/github';
import { pickPackModel } from '../../packs/__tests__/pack-model-test-utils';
import { ModelRoutingSection } from '../ModelRoutingSection';

const FACTORY_URL = `${TEST_BASE_URL}/web/factory/projects/fp-1`;

function stubFactory(modelScope: FactoryModelScope, patchStatus = 200, project: Record<string, unknown> = {}) {
  const patchedBodies: unknown[] = [];
  let saved = modelScope;
  server.use(
    http.get(`${TEST_BASE_URL}/web/config/default-model`, () =>
      HttpResponse.json({ modelId: null, thinkingLevel: null, modelPacks: [], defaultModelPackId: null }),
    ),
    http.get(FACTORY_URL, () =>
      HttpResponse.json({ project: { id: 'fp-1', name: 'Mastra', ...project, modelScope: saved } }),
    ),
    http.get(`${TEST_BASE_URL}/web/config/models`, () =>
      HttpResponse.json({
        models: [{ id: 'openai/gpt-5', provider: 'openai', modelName: 'gpt-5', hasApiKey: true }],
      }),
    ),
    http.patch<never, { modelScope?: FactoryModelScope }>(FACTORY_URL, async ({ request }) => {
      const body = await request.json();
      patchedBodies.push(body);
      if (patchStatus !== 200) return HttpResponse.json({ error: 'forbidden' }, { status: patchStatus });
      saved = body.modelScope ?? saved;
      return HttpResponse.json({ project: { id: 'fp-1', name: 'Mastra', modelScope: saved } });
    }),
  );
  return patchedBodies;
}

const renderRoutingSection = (entry = '/factories/fp-1/settings/models') =>
  renderWithProviders(
    <MemoryRouter initialEntries={[entry]}>
      <ModelRoutingSection factoryId="fp-1" />
    </MemoryRouter>,
  );

const routing = (label: string) => screen.getByRole('radio', { name: label });
const region = (label: string) => screen.getByRole('region', { name: label });

async function confirmSwitch(user: ReturnType<typeof userEvent.setup>) {
  const dialog = await screen.findByRole('alertdialog');
  await user.click(within(dialog).getByRole('button', { name: 'Switch for everyone' }));
}

describe('ModelRoutingSection', () => {
  it('routes chats to personal defaults and work-item runs to Factory defaults in a hybrid Factory', async () => {
    stubFactory('hybrid');
    renderRoutingSection();

    await waitFor(() => expect(routing('Hybrid')).toBeChecked());
    expect(within(region('Personal defaults')).getByText('Chats')).toBeInTheDocument();
    expect(within(region('Factory defaults')).getByText('Work-item runs')).toBeInTheDocument();
    expect(
      await within(region('Personal defaults')).findByRole('button', { name: 'Choose a model' }),
    ).toBeInTheDocument();
    expect(
      await within(region('Factory defaults')).findByRole('button', { name: 'Choose a model' }),
    ).toBeInTheDocument();
  });

  it('saves a new routing and collapses the defaults it leaves unused', async () => {
    const patchedBodies = stubFactory('user');
    const user = userEvent.setup();
    const { client } = renderRoutingSection();

    await waitFor(() => expect(routing('Personal')).toBeChecked());
    expect(within(region('Factory defaults')).getByText('Not used in this scope')).toBeInTheDocument();
    expect(
      within(region('Factory defaults')).queryByRole('button', { name: 'Choose a model' }),
    ).not.toBeInTheDocument();

    await user.click(routing('Factory'));
    await confirmSwitch(user);
    await waitForMutationsIdle(client);

    expect(patchedBodies).toEqual([{ modelScope: 'factory' }]);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(routing('Factory')).toBeChecked();
    expect(within(region('Factory defaults')).getByText('Chats')).toBeInTheDocument();
    expect(within(region('Personal defaults')).getByText('Not used in this scope')).toBeInTheDocument();
    expect(
      within(region('Personal defaults')).queryByRole('button', { name: 'Choose a model' }),
    ).not.toBeInTheDocument();
    expect(within(region('Factory defaults')).getByRole('button', { name: 'Add provider' })).toBeInTheDocument();
    expect(within(region('Factory defaults')).queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
  });

  it('warns that a routing change affects everyone and lists the lanes it reroutes', async () => {
    stubFactory('hybrid');
    const user = userEvent.setup();
    renderRoutingSection();

    await waitFor(() => expect(routing('Hybrid')).toBeChecked());
    await user.click(routing('Factory'));

    const dialog = await screen.findByRole('alertdialog', { name: 'Switch model routing to Factory?' });
    expect(dialog).toHaveTextContent('not just you');
    const changes = within(dialog).getByRole('list', { name: 'What changes' });
    expect(
      within(changes)
        .getAllByRole('listitem')
        .map(item => item.textContent),
    ).toEqual(['Chats:Personal defaultsFactory defaults']);
  });

  it.each([
    { from: 'hybrid', to: 'Personal', warns: true },
    { from: 'factory', to: 'Personal', warns: true },
    { from: 'hybrid', to: 'Factory', warns: false },
    { from: 'user', to: 'Hybrid', warns: false },
  ] as const)('warns that started work items stop: $from to $to is $warns', async ({ from, to, warns }) => {
    stubFactory(from);
    const user = userEvent.setup();
    renderRoutingSection();

    await waitFor(() =>
      expect(routing({ hybrid: 'Hybrid', factory: 'Factory', user: 'Personal' }[from])).toBeChecked(),
    );
    await user.click(routing(to));

    const dialog = await screen.findByRole('alertdialog', { name: `Switch model routing to ${to}?` });
    const warning = within(dialog).queryByText(/Work items the Factory has already started will stop/);
    if (warns) expect(warning).toBeInTheDocument();
    else expect(warning).not.toBeInTheDocument();
  });

  it('keeps the saved routing when the switch is cancelled', async () => {
    const patchedBodies = stubFactory('user');
    const user = userEvent.setup();
    renderRoutingSection();

    await waitFor(() => expect(routing('Personal')).toBeChecked());
    await user.click(routing('Hybrid'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(patchedBodies).toEqual([]);
    expect(routing('Personal')).toBeChecked();
    expect(within(region('Personal defaults')).getByText('Work-item runs')).toBeInTheDocument();
  });

  it('drops an open routing request when the page moves to another Factory', async () => {
    const patchedBodies = stubFactory('user');
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/fp-2`, () =>
        HttpResponse.json({ project: { id: 'fp-2', name: 'Other', modelScope: 'user' } }),
      ),
    );
    const user = userEvent.setup();
    const { rerender } = renderRoutingSection();

    await waitFor(() => expect(routing('Personal')).toBeChecked());
    await user.click(routing('Factory'));
    await screen.findByRole('alertdialog');

    rerender(
      <MemoryRouter initialEntries={['/factories/fp-2/settings/models']}>
        <ModelRoutingSection factoryId="fp-2" />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('radio', { name: 'Personal' })).toBeChecked();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    rerender(
      <MemoryRouter initialEntries={['/factories/fp-1/settings/models']}>
        <ModelRoutingSection factoryId="fp-1" />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('radio', { name: 'Personal' })).toBeChecked();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(patchedBodies).toEqual([]);
  });

  it('keeps a save in flight guarded after the page leaves the Factory and comes back', async () => {
    const patchedBodies: unknown[] = [];
    let releasePatch!: () => void;
    const patchHeld = new Promise<void>(resolve => (releasePatch = resolve));
    stubFactory('user');
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/fp-2`, () =>
        HttpResponse.json({ project: { id: 'fp-2', name: 'Other', modelScope: 'user' } }),
      ),
      http.patch<never, { modelScope?: FactoryModelScope }>(FACTORY_URL, async ({ request }) => {
        patchedBodies.push(await request.json());
        await patchHeld;
        return HttpResponse.json({ project: { id: 'fp-1', name: 'Mastra', modelScope: 'factory' } });
      }),
    );
    const user = userEvent.setup();
    const { client, rerender } = renderRoutingSection();

    await waitFor(() => expect(routing('Personal')).toBeChecked());
    await user.click(routing('Factory'));
    await confirmSwitch(user);
    await waitFor(() => expect(patchedBodies).toHaveLength(1));

    rerender(
      <MemoryRouter initialEntries={['/factories/fp-2/settings/models']}>
        <ModelRoutingSection factoryId="fp-2" />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('radio', { name: 'Personal' })).toBeChecked();
    rerender(
      <MemoryRouter initialEntries={['/factories/fp-1/settings/models']}>
        <ModelRoutingSection factoryId="fp-1" />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('radio', { name: 'Factory' })).toBeChecked();
    await user.click(routing('Hybrid'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    releasePatch();
    await waitForMutationsIdle(client);
    expect(patchedBodies).toEqual([{ modelScope: 'factory' }]);
    expect(routing('Factory')).toBeChecked();
  });

  it('lets an admin create a Factory pack from the unused Factory card in Personal routing', async () => {
    const patchedBodies = stubFactory('user');
    const user = userEvent.setup();
    const { client } = renderRoutingSection();

    await waitFor(() => expect(routing('Personal')).toBeChecked());
    const factoryDefaults = region('Factory defaults');
    await user.click(within(factoryDefaults).getByRole('button', { name: 'Settings' }));
    await pickPackModel(user, 'Choose a model', 'GPT-5', factoryDefaults);
    await waitForMutationsIdle(client);

    expect(patchedBodies).toEqual([
      {
        modelPacks: [
          {
            id: 'default',
            name: 'Default',
            models: [{ modelId: 'openai/gpt-5', thinkingLevel: DEFAULT_THINKING_LEVEL }],
          },
        ],
        defaultModelPackId: 'default',
      },
    ]);
  });

  it('opens the unused Factory card when a link targets it', async () => {
    stubFactory('user');
    renderRoutingSection('/factories/fp-1/settings/models#factory-defaults');

    expect(
      await within(await screen.findByRole('region', { name: 'Factory defaults' })).findByRole('button', {
        name: 'Choose a model',
      }),
    ).toBeInTheDocument();
  });

  it('keeps the saved routing when a change is rejected', async () => {
    stubFactory('hybrid', 403);
    const user = userEvent.setup();
    const { client } = renderRoutingSection();

    await waitFor(() => expect(routing('Hybrid')).toBeChecked());
    await user.click(routing('Factory'));
    await confirmSwitch(user);
    await waitForMutationsIdle(client);

    expect(screen.getByRole('alert')).toHaveTextContent('Failed to update Factory (403)');
    expect(routing('Hybrid')).toBeChecked();
  });

  it('keeps an unsaved pack edit on screen when a refresh of the Factory fails', async () => {
    stubFactory('factory', 200, {
      modelPacks: [{ id: 'build', name: 'Build', models: [{ modelId: 'openai/gpt-5', thinkingLevel: 'high' }] }],
      defaultModelPackId: 'build',
    });
    const user = userEvent.setup();
    const { client } = renderRoutingSection();

    await waitFor(() => expect(routing('Factory')).toBeChecked());
    await user.click(await screen.findByRole('button', { name: 'Build actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const name = screen.getByRole('textbox', { name: 'Pack name' });
    await user.clear(name);
    await user.type(name, 'Deep');

    server.use(http.get(FACTORY_URL, () => HttpResponse.json({ error: 'unavailable' }, { status: 503 })));
    await act(() => client.refetchQueries({ type: 'active' }));

    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load Factory (503)');
    expect(routing('Factory')).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Pack name' })).toHaveValue('Deep');
  });

  it('offers no routing to pick when the Factory cannot be loaded', async () => {
    server.use(http.get(FACTORY_URL, () => HttpResponse.json({ error: 'unavailable' }, { status: 503 })));
    renderRoutingSection();

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load Factory (503)');
    expect(screen.queryByRole('radiogroup', { name: 'Model routing' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Personal defaults' })).not.toBeInTheDocument();
  });
});
