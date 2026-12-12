import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, renderWithProviders, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import { queryKeys } from '../../../../../api/keys';
import type { IntakeSourceBinding } from '../../../factory/services/intake';
import { RoutedSourcePicker } from '../IntakeSourceRouting';

const factories = [
  { id: 'fp-1', name: 'Acme' },
  { id: 'fp-2', name: 'Globex' },
];

function stub(initial: IntakeSourceBinding[]) {
  let bindings = initial;
  const saved: unknown[] = [];
  server.use(
    http.get(`${TEST_BASE_URL}/web/intake/bindings`, () => HttpResponse.json({ bindings })),
    http.put<never, IntakeSourceBinding & { factoryProjectId: string | null }>(
      `${TEST_BASE_URL}/web/intake/bindings`,
      async ({ request }) => {
        const body = await request.json();
        saved.push(body);
        bindings = body.factoryProjectId ? [{ ...body, factoryProjectId: body.factoryProjectId }] : [];
        return HttpResponse.json({ bindings });
      },
    ),
  );
  return saved;
}

const renderRouting = () =>
  renderWithProviders(
    <RoutedSourcePicker
      integrationId="linear"
      routingLabel="Linear"
      factories={factories}
      label="Linear projects and teams"
      addLabel="Add project or team"
      groups={[{ id: 'linear', items: [{ id: 'proj-1', label: 'Releases' }] }]}
      selectedIds={['proj-1']}
      saving={false}
      onToggleItem={() => {}}
    />,
  );

function AddableRouting({ factoryList }: { factoryList: { id: string; name: string }[] }) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  return (
    <RoutedSourcePicker
      integrationId="linear"
      routingLabel="Linear"
      factories={factoryList}
      label="Linear projects and teams"
      addLabel="Add project or team"
      groups={[{ id: 'linear', items: [{ id: 'proj-1', label: 'Releases' }] }]}
      selectedIds={selectedIds}
      saving={false}
      onToggleItem={id =>
        setSelectedIds(current => (current.includes(id) ? current.filter(other => other !== id) : [...current, id]))
      }
    />
  );
}

/** Renders an initially empty picker inside the settings route of `activeFactoryId`. */
const renderAddable = (factoryList = factories, activeFactoryId = 'none') =>
  renderWithProviders(
    <MemoryRouter initialEntries={[`/factories/${activeFactoryId}/settings/intake`]}>
      <Routes>
        <Route path="/factories/:factoryId/settings/intake" element={<AddableRouting factoryList={factoryList} />} />
      </Routes>
      <Toaster position="bottom-right" />
    </MemoryRouter>,
  );

async function addReleases(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add project or team to Linear projects and teams' }));
  await user.click(await screen.findByRole('button', { name: 'Add Releases' }));
  await user.keyboard('{Escape}');
  return screen.findByRole('combobox', { name: 'Factory for Releases' });
}

describe('RoutedSourcePicker auto-routing', () => {
  it('routes a newly added source to the only factory', async () => {
    const saved = stub([]);
    const user = userEvent.setup();
    renderAddable([factories[0]]);

    const factory = await addReleases(user);

    expect(factory).toHaveTextContent('Acme');
    expect(screen.queryByText(/won't be picked up/)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(saved).toEqual([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' }]),
    );
  });

  it('routes a newly added source to the factory whose settings are open', async () => {
    const saved = stub([]);
    const user = userEvent.setup();
    renderAddable(factories, 'fp-2');

    expect(await addReleases(user)).toHaveTextContent('Globex');
    await waitFor(() =>
      expect(saved).toEqual([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-2' }]),
    );
  });

  it('leaves a newly added source unrouted when several factories exist and none is open', async () => {
    const saved = stub([]);
    const user = userEvent.setup();
    renderAddable(factories, 'unknown');

    expect(await addReleases(user)).toHaveTextContent('Not routed');
    expect(screen.getByText("Not routed. This source's issues won't be picked up.")).toBeInTheDocument();
    expect(saved).toEqual([]);
  });

  it('routes a source added before the routes finish loading once they load', async () => {
    const saved = stub([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    server.use(
      http.get(`${TEST_BASE_URL}/web/intake/bindings`, async () => {
        await gate;
        return HttpResponse.json({ bindings: [] });
      }),
    );
    const user = userEvent.setup();
    renderAddable([factories[0]]);

    await user.click(await screen.findByRole('button', { name: 'Add project or team to Linear projects and teams' }));
    await user.click(await screen.findByRole('button', { name: 'Add Releases' }));
    await user.keyboard('{Escape}');
    expect(saved).toEqual([]);

    release();

    await waitFor(() =>
      expect(saved).toEqual([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' }]),
    );
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Factory for Releases' })).toHaveTextContent('Acme'),
    );
  });

  it('leaves a source removed before the routes finish loading unrouted', async () => {
    const saved = stub([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    server.use(
      http.get(`${TEST_BASE_URL}/web/intake/bindings`, async () => {
        await gate;
        return HttpResponse.json({ bindings: [] });
      }),
    );
    const user = userEvent.setup();
    const { client } = renderAddable([factories[0]]);

    await user.click(await screen.findByRole('button', { name: 'Add project or team to Linear projects and teams' }));
    await user.click(await screen.findByRole('button', { name: 'Add Releases' }));
    await user.click(await screen.findByRole('button', { name: 'Remove Releases' }));
    await user.keyboard('{Escape}');

    release();

    await waitFor(() => expect(client.getQueryState(queryKeys.intakeBindings())?.status).toBe('success'));
    await waitForMutationsIdle(client);
    expect(saved).toEqual([]);
  });

  it('keeps the route a re-added source already has', async () => {
    const saved = stub([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' }]);
    const user = userEvent.setup();
    renderAddable(factories, 'fp-2');

    expect(await addReleases(user)).toHaveTextContent('Acme');
    expect(saved).toEqual([]);
  });

  it('replaces a route to a factory that no longer exists', async () => {
    const saved = stub([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-gone' }]);
    const user = userEvent.setup();
    renderAddable(factories, 'fp-2');

    expect(await addReleases(user)).toHaveTextContent('Globex');
    await waitFor(() =>
      expect(saved).toEqual([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-2' }]),
    );
  });

  it('lets the user set an automatically routed source back to Not routed', async () => {
    const saved = stub([]);
    const user = userEvent.setup();
    renderAddable([factories[0]]);

    const factory = await addReleases(user);
    await waitFor(() => expect(saved).toHaveLength(1));
    await user.click(factory);
    await user.click(await screen.findByRole('option', { name: 'Not routed' }));

    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1]).toMatchObject({ factoryProjectId: null });
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Factory for Releases' })).toHaveTextContent('Not routed'),
    );
  });

  it('keeps the source selected and shows the error when the automatic route fails to save', async () => {
    stub([]);
    server.use(
      http.put(`${TEST_BASE_URL}/web/intake/bindings`, () =>
        HttpResponse.json({ error: 'Routing is down' }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    renderAddable([factories[0]]);

    await addReleases(user);

    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Factory for Releases' })).toHaveTextContent('Not routed'),
    );
    expect(await screen.findByText('Routing is down')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Releases' })).toBeInTheDocument();
  });
});

describe('RoutedSourcePicker', () => {
  it('routes a selected source from its own row', async () => {
    stub([]);
    renderRouting();
    const row = await screen.findByRole('listitem');
    await waitFor(() => expect(within(row).getByRole('combobox', { name: 'Factory for Releases' })).toBeEnabled());
    expect(within(row).getByText("Not routed. This source's issues won't be picked up.")).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Remove Releases' })).toBeInTheDocument();
  });

  it('shows a routed project with its Factory instead of as not routed', async () => {
    stub([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' }]);
    renderRouting();

    const factory = await screen.findByRole('combobox', { name: 'Factory for Releases' });
    await waitFor(() => expect(factory).toHaveTextContent('Acme'));
    expect(screen.queryByText(/won't be picked up/)).not.toBeInTheDocument();
  });

  it('saves the Factory again when it is re-picked', async () => {
    const saved = stub([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' }]);
    const user = userEvent.setup();
    renderRouting();

    const factory = await screen.findByRole('combobox', { name: 'Factory for Releases' });
    await waitFor(() => expect(factory).toBeEnabled());
    await user.click(factory);
    await user.click(await screen.findByRole('option', { name: 'Acme' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ factoryProjectId: 'fp-1' });
  });

  it('moves the project to a different Factory', async () => {
    const saved = stub([{ integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' }]);
    const user = userEvent.setup();
    renderRouting();

    const factory = await screen.findByRole('combobox', { name: 'Factory for Releases' });
    await waitFor(() => expect(factory).toBeEnabled());
    await user.click(factory);
    await user.click(await screen.findByRole('option', { name: 'Globex' }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ factoryProjectId: 'fp-2' });
  });

  it('shows the picked Factory at once and puts the previous route back when the server refuses it', async () => {
    stub([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    server.use(
      http.put(`${TEST_BASE_URL}/web/intake/bindings`, async () => {
        await gate;
        return HttpResponse.json({ error: 'factory_project_not_found' }, { status: 404 });
      }),
    );
    const user = userEvent.setup();
    renderRouting();

    const factory = await screen.findByRole('combobox', { name: 'Factory for Releases' });
    await waitFor(() => expect(factory).toBeEnabled());
    await user.click(factory);
    await user.click(await screen.findByRole('option', { name: 'Acme' }));

    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Factory for Releases' })).toHaveTextContent('Acme'),
    );

    release();

    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Factory for Releases' })).toHaveTextContent('Not routed'),
    );
  });

  it('offers a retry instead of editable routes when the routes fail to load', async () => {
    const binding = { integrationId: 'linear', sourceId: 'proj-1', factoryProjectId: 'fp-1' };
    stub([binding]);
    let failBindings = true;
    server.use(
      http.get(`${TEST_BASE_URL}/web/intake/bindings`, () =>
        failBindings ? new HttpResponse(null, { status: 500 }) : HttpResponse.json({ bindings: [binding] }),
      ),
    );
    const user = userEvent.setup();
    renderRouting();

    expect(await screen.findByText('Routing is unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Factory for Releases' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Not routed/)).not.toBeInTheDocument();

    failBindings = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: 'Factory for Releases' })).toHaveTextContent('Acme');
  });
});
