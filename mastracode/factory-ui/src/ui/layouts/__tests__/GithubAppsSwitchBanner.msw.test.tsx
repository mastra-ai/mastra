/**
 * The banner asking an org admin still on the legacy GitHub App to switch to
 * the Mastra Factory apps. Drives the real services and React Query stack;
 * only the network is mocked.
 */
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';

import { server } from '../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../e2e/ui/render';
import type { GithubStatus } from '../../domains/workspaces/services/github';
import type { GithubSwitchStatus } from '../../domains/workspaces/services/githubApps';
import { GithubAppsSwitchBanner } from '../GithubAppsSwitchBanner';

const legacy: GithubStatus = {
  enabled: true,
  mode: 'legacy',
  connected: true,
  installations: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization' }],
  reason: 'ready',
};

const switchable: GithubSwitchStatus = {
  mode: 'legacy',
  switchedAt: null,
  connections: [],
  plan: {
    ready: false,
    missing: { apps: ['factory-github', 'factory-reviews-github'], accounts: [], repositories: [], unreadable: [] },
  },
};

function serve(githubStatus: GithubStatus, switchStatus: GithubSwitchStatus | 'forbidden') {
  const calls = { statusReads: 0, switchReads: 0 };
  server.use(
    http.get(`${TEST_BASE_URL}/web/github/status`, () => {
      calls.statusReads += 1;
      return HttpResponse.json(githubStatus);
    }),
    http.get(`${TEST_BASE_URL}/web/integrations/platform/github/switch`, () => {
      calls.switchReads += 1;
      return switchStatus === 'forbidden'
        ? HttpResponse.json({ error: 'organization_admin_required' }, { status: 403 })
        : HttpResponse.json(switchStatus);
    }),
  );
  return calls;
}

function renderBanner() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/factories/f-1/board']}>
      <Routes>
        <Route path="/factories/:factoryId/board" element={<GithubAppsSwitchBanner />} />
        <Route path="/factories/:factoryId/settings/repositories" element={<p>Repositories settings</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const banner = () => screen.queryByRole('region', { name: 'Switch GitHub to the Mastra Factory apps' });

describe('the GitHub apps switch banner', () => {
  beforeEach(() => sessionStorage.clear());

  it('tells an admin on the legacy app why to switch, and takes them to the switch', async () => {
    serve(legacy, switchable);
    renderBanner();

    expect(
      await screen.findByText(/GitHub doesn't let an app approve its own pull requests, so Factory uses two/),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Set up the apps' }));
    expect(await screen.findByText('Repositories settings')).toBeInTheDocument();
  });

  it('stays away for the rest of the session once dismissed', async () => {
    serve(legacy, switchable);
    const { unmount } = renderBanner();

    await userEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    expect(banner()).not.toBeInTheDocument();
    unmount();

    const calls = serve(legacy, switchable);
    const { client } = renderBanner();
    await waitFor(() => expect(client.getQueryState(['github', 'status'])?.status).toBe('success'));
    expect(calls.switchReads).toBe(0);
    expect(banner()).not.toBeInTheDocument();
  });

  it('never shows to a member who may not switch the org', async () => {
    const calls = serve(legacy, 'forbidden');
    renderBanner();

    await waitFor(() => expect(calls.switchReads).toBe(1));
    expect(banner()).not.toBeInTheDocument();
  });

  it('ignores a switch status already loaded elsewhere when the org has no GitHub on the legacy app', async () => {
    const calls = serve({ ...legacy, connected: false, installations: [], reason: 'not_connected' }, switchable);
    const { client } = renderBanner();
    // Settings' Source control loads the switch status for an admin whose org isn't connected.
    client.setQueryData(['github', 'switch'], switchable);

    await waitFor(() => expect(calls.statusReads).toBe(1));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(banner()).not.toBeInTheDocument();
  });

  it('never shows once the org has switched, or while it has no GitHub on the legacy app', async () => {
    for (const status of [
      { ...legacy, mode: 'connect' as const },
      { ...legacy, connected: false, installations: [], reason: 'not_connected' as const },
      { ...legacy, mode: undefined },
    ]) {
      const calls = serve(status, switchable);
      const { client, unmount } = renderBanner();
      await waitFor(() => expect(calls.statusReads).toBe(1));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(calls.switchReads).toBe(0);
      expect(banner()).not.toBeInTheDocument();
      unmount();
    }
  });
});
