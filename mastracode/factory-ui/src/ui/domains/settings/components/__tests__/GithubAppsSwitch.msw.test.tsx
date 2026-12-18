/**
 * The org admin's move from the legacy GitHub App to the GitHub app on Connect.
 * Drives the real services and React Query stack; only the network (and the
 * Nango popup) is mocked.
 */
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import type { PlatformProviderConnection } from '../../../factory/services/platformConnect';
import type { GithubStatus } from '../../../workspaces/services/github';
import type { GithubSwitchMissing, GithubSwitchStatus } from '../../../workspaces/services/githubApps';
import { FACTORY_GITHUB_APP_NAME } from '../GithubAppsSwitch';
import { SourceControlConnections } from '../SourceControlConnections';

const authCalls: string[] = [];
vi.mock('@nangohq/frontend', () => {
  class Nango {
    auth(integrationId: string) {
      authCalls.push(integrationId);
      return Promise.resolve({ connectionId: 'vendor-connection', providerConfigKey: integrationId });
    }
  }
  class AuthError extends Error {
    type = 'unknown';
  }
  return { default: Nango, AuthError };
});

const SWITCH_URL = `${TEST_BASE_URL}/web/integrations/platform/github/switch`;

const noneMissing = (): GithubSwitchMissing => ({ app: false, accounts: [], repositories: [], unreadable: [] });

const legacyStatus: GithubStatus = {
  enabled: true,
  mode: 'legacy',
  connected: true,
  installations: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization' }],
  reason: 'ready',
};

interface World {
  githubStatus: GithubStatus;
  switchStatus: GithubSwitchStatus | 'forbidden';
  /** Answers the switch POST; switches when it's absent or returns nothing. */
  onSwitch?: () => Response | undefined;
  /** Answers using an existing connection; defaults to linking it. */
  onUse?: () => Response;
}

function serve(world: World) {
  const calls = { switches: 0, sessions: [] as string[], switchReads: 0, uses: [] as unknown[] };
  server.use(
    http.get(`${TEST_BASE_URL}/web/github/status`, () => HttpResponse.json(world.githubStatus)),
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, user: { userId: 'user-1', organizationId: 'org_1' } }),
    ),
    http.get(SWITCH_URL, () => {
      calls.switchReads += 1;
      return world.switchStatus === 'forbidden'
        ? HttpResponse.json({ error: 'forbidden' }, { status: 403 })
        : HttpResponse.json(world.switchStatus);
    }),
    http.post(SWITCH_URL, () => {
      calls.switches += 1;
      const answer = world.onSwitch?.();
      if (answer) return answer;
      world.switchStatus = { mode: 'connect', switchedAt: 1, connections: [], available: [] };
      world.githubStatus = {
        ...world.githubStatus,
        mode: 'connect',
        connected: true,
        platformProjectId: 'proj_1',
        installations: [
          { installationId: 900, accountLogin: 'acme', accountType: 'Organization', connectionId: 'conn-github' },
        ],
      };
      return HttpResponse.json({ switched: true, mode: 'connect', switchedAt: 1 });
    }),
    http.post(`${SWITCH_URL}/connections`, async ({ request }) => {
      const body = (await request.json()) as { connectionId: string };
      calls.uses.push(body);
      if (world.onUse) return world.onUse();
      if (world.switchStatus === 'forbidden') return HttpResponse.json({ error: 'forbidden' }, { status: 403 });
      const used = world.switchStatus.available.find(connection => connection.id === body.connectionId);
      if (!used) return HttpResponse.json({ error: 'connection_not_found' }, { status: 404 });
      world.switchStatus = {
        ...world.switchStatus,
        connections: [...world.switchStatus.connections, used],
        available: world.switchStatus.available.filter(connection => connection !== used),
        plan: { ready: true, missing: noneMissing() },
      };
      return HttpResponse.json({ linked: true });
    }),
    http.post(`${TEST_BASE_URL}/web/integrations/platform/:provider/connect-session`, ({ params }) => {
      const provider = String(params.provider);
      calls.sessions.push(provider);
      return HttpResponse.json(
        {
          connectionId: `new-${provider}`,
          integrationId: provider,
          connectUrl: 'https://example.com/consent',
          sessionToken: 'session-token',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
        { status: 201 },
      );
    }),
    http.get(`${TEST_BASE_URL}/web/integrations/platform/:provider/connections`, ({ params }) => {
      const provider = String(params.provider);
      const connections: PlatformProviderConnection[] = [
        { id: `new-${provider}`, integrationId: provider, status: 'active', accountLabel: 'acme' },
      ];
      return HttpResponse.json({ connections });
    }),
  );
  return calls;
}

function renderSourceControl() {
  return renderWithProviders(
    <MemoryRouter>
      <SourceControlConnections />
      <Toaster />
    </MemoryRouter>,
  );
}

const sourceControl = () => screen.getByRole('region', { name: 'Source control' });
const rowOf = (text: string) => {
  const row = within(sourceControl()).getByText(text).closest<HTMLElement>('[data-slot="settings-item"]');
  if (!row) throw new Error(`${text} row is missing`);
  return row;
};

describe('Switching GitHub to the GitHub app', () => {
  beforeEach(() => {
    authCalls.length = 0;
    server.use(
      http.get(`${TEST_BASE_URL}/web/gitlab/status`, () =>
        HttpResponse.json({ error: 'unavailable' }, { status: 404 }),
      ),
    );
  });

  it('tells a member who may not switch the org that an admin connects GitHub, and never shows the legacy app', async () => {
    const calls = serve({ githubStatus: legacyStatus, switchStatus: 'forbidden' });
    renderSourceControl();

    expect(
      await within(sourceControl()).findByText('An organization admin connects GitHub for Factory.'),
    ).toBeInTheDocument();
    expect(calls.switchReads).toBe(1);
    expect(within(sourceControl()).queryByText('acme')).not.toBeInTheDocument();
    expect(within(sourceControl()).queryByRole('button', { name: 'Manage GitHub connection' })).not.toBeInTheDocument();
    expect(within(sourceControl()).queryByText('Switch to the GitHub app')).not.toBeInTheDocument();
  });

  it('never asks a server without the switch, or an org that has already switched', async () => {
    for (const mode of [undefined, 'connect'] as const) {
      const calls = serve({ githubStatus: { ...legacyStatus, mode }, switchStatus: 'forbidden' });
      const { unmount } = renderSourceControl();
      expect(await within(sourceControl()).findByText('acme')).toBeInTheDocument();
      expect(calls.switchReads).toBe(0);
      expect(within(sourceControl()).queryByText('Switch to the GitHub app')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('asks for the app first, and installs it through a connect session', async () => {
    const calls = serve({
      githubStatus: legacyStatus,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [],
        available: [],
        plan: { ready: false, missing: { ...noneMissing(), app: true } },
      },
    });
    const { client } = renderSourceControl();

    await within(sourceControl()).findByText('Switch to the GitHub app');
    const switchRow = rowOf('Switch to the GitHub app');
    expect(within(switchRow).getByText('Install the GitHub app first.')).toBeInTheDocument();
    expect(
      within(switchRow).getByText(/Factory now works with GitHub through one app on Mastra Connect/),
    ).toBeInTheDocument();
    expect(within(switchRow).getByRole('button', { name: 'Switch' })).toBeDisabled();

    const appRow = rowOf('GitHub');
    expect(
      within(appRow).getByText('Pushes branches, opens pull requests and reviews them. Not installed.'),
    ).toBeInTheDocument();
    await userEvent.click(within(appRow).getByRole('button', { name: 'Connect GitHub app' }));

    await waitFor(() => expect(calls.sessions).toEqual(['github']));
    await waitFor(() => expect(authCalls).toEqual(['github']));
    await waitForMutationsIdle(client);
    expect(calls.switches).toBe(0);
  });

  it('says the app is installed without naming an account it has no name for', async () => {
    serve({
      githubStatus: legacyStatus,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [
          { id: 'conn-github', status: 'active', accountLogin: null },
          { id: 'conn-github-2', status: 'active', accountLogin: 'acme' },
          { id: 'conn-github-3', status: 'active', accountLogin: null },
        ],
        available: [],
        plan: { ready: false, missing: noneMissing() },
      },
    });
    const { unmount } = renderSourceControl();
    expect(
      await within(sourceControl()).findByText(
        'Pushes branches, opens pull requests and reviews them. Installed on acme.',
      ),
    ).toBeInTheDocument();
    unmount();

    serve({
      githubStatus: legacyStatus,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [{ id: 'conn-github', status: 'active', accountLogin: null }],
        available: [],
        plan: { ready: false, missing: noneMissing() },
      },
    });
    renderSourceControl();
    expect(
      await within(sourceControl()).findByText('Pushes branches, opens pull requests and reviews them. Installed.'),
    ).toBeInTheDocument();
  });

  it('lists the accounts and repositories still out of reach', async () => {
    serve({
      githubStatus: legacyStatus,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [],
        available: [],
        plan: {
          ready: false,
          missing: {
            ...noneMissing(),
            accounts: [{ accountLogin: 'globex' }],
            repositories: [{ slug: 'acme/api', githubRepositoryId: '102', accountLogin: 'acme' }],
          },
        },
      },
    });
    renderSourceControl();

    const blockers = await screen.findByRole('list', { name: 'Before you can switch' });
    expect(
      within(blockers)
        .getAllByRole('listitem')
        .map(item => item.textContent),
    ).toEqual(['Install the GitHub app on globex', 'Give the GitHub app access to acme/api']);
    expect(within(rowOf('Switch to the GitHub app')).getByRole('button', { name: 'Switch' })).toBeDisabled();
  });

  it('switches once confirmed, then shows the org on the new app', async () => {
    const calls = serve({
      githubStatus: legacyStatus,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [{ id: 'conn-github', status: 'active', accountLogin: 'acme' }],
        available: [],
        plan: { ready: true, missing: noneMissing() },
      },
    });
    renderSourceControl();

    await within(sourceControl()).findByText('Switch to the GitHub app');
    const switchRow = rowOf('Switch to the GitHub app');
    expect(within(switchRow).getByText('The app reaches every repository linked to a project.')).toBeInTheDocument();
    expect(
      within(rowOf('GitHub')).getByText('Pushes branches, opens pull requests and reviews them. Installed on acme.'),
    ).toBeInTheDocument();
    await userEvent.click(within(switchRow).getByRole('button', { name: 'Switch' }));

    const dialog = await screen.findByRole('dialog', { name: 'Switch GitHub to the GitHub app?' });
    expect(calls.switches).toBe(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Switch' }));

    await waitFor(() =>
      expect(within(sourceControl()).queryByText('Switch to the GitHub app')).not.toBeInTheDocument(),
    );
    expect(calls.switches).toBe(1);
    // Manage opens the app's connection in the Factory's Platform project.
    await waitFor(() =>
      expect(within(rowOf('acme')).getByRole('link', { name: 'Manage GitHub app connection' })).toHaveAttribute(
        'href',
        'https://projects.mastra.ai/orgs/org_1/projects/proj_1/settings/connect/conn-github',
      ),
    );
    expect(within(sourceControl()).queryByRole('button', { name: 'Manage GitHub connection' })).not.toBeInTheDocument();
  });

  it.each([
    ['both recorded', 'conn-globex'],
    ['one not recorded yet', undefined],
  ])("opens the project's Connect page to manage an app installed on more than one account, %s", async (_, globex) => {
    serve({
      githubStatus: {
        ...legacyStatus,
        mode: 'connect',
        platformProjectId: 'proj_1',
        installations: [
          { installationId: 900, accountLogin: 'acme', accountType: 'Organization', connectionId: 'conn-acme' },
          {
            installationId: 910,
            accountLogin: 'globex',
            accountType: 'Organization',
            ...(globex ? { connectionId: globex } : {}),
          },
        ],
      },
      switchStatus: { mode: 'connect', switchedAt: 1, connections: [], available: [] },
    });
    renderSourceControl();

    await waitFor(() =>
      expect(within(rowOf('acme, globex')).getByRole('link', { name: 'Manage GitHub app connection' })).toHaveAttribute(
        'href',
        'https://projects.mastra.ai/orgs/org_1/projects/proj_1/settings/connect',
      ),
    );
  });

  it('keeps the org on the legacy app when the server refuses the switch', async () => {
    const calls = serve({
      githubStatus: legacyStatus,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [],
        available: [],
        plan: { ready: true, missing: noneMissing() },
      },
      onSwitch: () =>
        HttpResponse.json(
          { error: 'switch_preconditions_failed', plan: { ready: false, missing: noneMissing() } },
          { status: 409 },
        ),
    });
    renderSourceControl();

    await within(sourceControl()).findByText('Switch to the GitHub app');
    const switchRow = rowOf('Switch to the GitHub app');
    await userEvent.click(within(switchRow).getByRole('button', { name: 'Switch' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Switch' }));

    await waitFor(() => expect(calls.switches).toBe(1));
    expect(await screen.findByText("Couldn't switch yet. Check what's still missing.")).toBeInTheDocument();
    expect(within(sourceControl()).getByText('Switch to the GitHub app')).toBeInTheDocument();
    // Still on the legacy app, which Factory no longer shows or manages.
    expect(within(sourceControl()).queryByText('acme')).not.toBeInTheDocument();
    expect(within(sourceControl()).queryByRole('button', { name: 'Manage GitHub connection' })).not.toBeInTheDocument();
  });

  describe('for an org with nothing on the legacy app to move', () => {
    const fresh: GithubStatus = { ...legacyStatus, connected: false, installations: [] };

    it('switches on its own once the app is installed, without asking', async () => {
      const world: World = {
        githubStatus: fresh,
        switchStatus: {
          mode: 'legacy',
          switchedAt: null,
          connections: [],
          available: [],
          plan: { ready: false, missing: { ...noneMissing(), app: true } },
        },
      };
      const calls = serve(world);
      renderSourceControl();

      const appRow = await waitFor(() => rowOf('GitHub'));
      expect(within(sourceControl()).queryByText('Switch to the GitHub app')).not.toBeInTheDocument();
      expect(calls.switches).toBe(0);

      // The admin installs the app; the next read finds it reaching everything.
      world.switchStatus = {
        mode: 'legacy',
        switchedAt: null,
        connections: [{ id: 'conn-github', status: 'active', accountLogin: 'acme' }],
        available: [],
        plan: { ready: true, missing: noneMissing() },
      };
      await userEvent.click(within(appRow).getByRole('button', { name: 'Connect GitHub app' }));

      await waitFor(() => expect(calls.switches).toBe(1));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() =>
        expect(within(rowOf('acme')).getByRole('link', { name: 'Manage GitHub app connection' })).toBeInTheDocument(),
      );
      expect(calls.switches).toBe(1);
    });

    it("says what holds the switch back once the app is installed but can't yet reach everything", async () => {
      const calls = serve({
        githubStatus: fresh,
        switchStatus: {
          mode: 'legacy',
          switchedAt: null,
          connections: [{ id: 'conn-github', status: 'active', accountLogin: 'acme' }],
          available: [],
          plan: {
            ready: false,
            missing: { ...noneMissing(), unreadable: [{ connectionId: 'conn-github', message: 'GitHub is down' }] },
          },
        },
      });
      renderSourceControl();

      const blockers = await within(sourceControl()).findByRole('list', { name: 'Before you can switch' });
      expect(
        within(blockers).getByText(`Couldn't read the ${FACTORY_GITHUB_APP_NAME}: GitHub is down`),
      ).toBeInTheDocument();
      expect(within(sourceControl()).queryByText('Switch to the GitHub app')).not.toBeInTheDocument();
      expect(calls.switches).toBe(0);
    });

    it('shows GitHub connected when another admin switched the org after its status was read', async () => {
      const connected: GithubStatus = {
        ...legacyStatus,
        mode: 'connect',
        platformProjectId: 'proj_1',
        installations: [
          { installationId: 900, accountLogin: 'acme', accountType: 'Organization', connectionId: 'conn-github' },
        ],
      };
      const calls = serve({
        githubStatus: legacyStatus,
        switchStatus: { mode: 'connect', switchedAt: 1, connections: [], available: [] },
      });
      let statusReads = 0;
      server.use(
        http.get(`${TEST_BASE_URL}/web/github/status`, () => {
          statusReads += 1;
          return HttpResponse.json(statusReads === 1 ? legacyStatus : connected);
        }),
      );
      renderSourceControl();

      await waitFor(() =>
        expect(within(rowOf('acme')).getByRole('link', { name: 'Manage GitHub app connection' })).toBeInTheDocument(),
      );
      expect(statusReads).toBeGreaterThan(1);
      expect(calls.switches).toBe(0);
    });

    // A suspended legacy installation isn't listed in status, but its projects still move with the switch.
    it('asks before switching when the plan moves projects that status does not list', async () => {
      const world: World = {
        githubStatus: fresh,
        switchStatus: {
          mode: 'legacy',
          switchedAt: null,
          connections: [{ id: 'conn-github', status: 'active', accountLogin: 'acme' }],
          available: [],
          plan: { ready: true, missing: noneMissing(), moving: true },
        },
      };
      const calls = serve(world);
      const { client } = renderSourceControl();

      await waitFor(() => expect(within(sourceControl()).getByText('Switch to the GitHub app')).toBeInTheDocument());
      await waitForMutationsIdle(client);
      expect(calls.switches).toBe(0);
    });

    it('names the repositories a refused switch conflicts on', async () => {
      serve({
        githubStatus: fresh,
        switchStatus: {
          mode: 'legacy',
          switchedAt: null,
          connections: [{ id: 'conn-github', status: 'active', accountLogin: 'acme' }],
          available: [],
          plan: { ready: true, missing: noneMissing() },
        },
        onSwitch: () =>
          HttpResponse.json(
            {
              error: 'installation_conflict',
              conflicts: [{ kind: 'repository', externalId: '900', repositorySlug: 'acme/app' }],
            },
            { status: 409 },
          ),
      });
      renderSourceControl();

      expect(
        await within(sourceControl()).findByText(
          "Couldn't set up GitHub on the app. These are already linked on the GitHub app: acme/app.",
        ),
      ).toBeInTheDocument();
      expect(within(sourceControl()).queryByText(/installation_conflict/)).not.toBeInTheDocument();
    });

    it('offers to try again when switching fails', async () => {
      let refuse = true;
      const calls = serve({
        githubStatus: fresh,
        switchStatus: {
          mode: 'legacy',
          switchedAt: null,
          connections: [{ id: 'conn-github', status: 'active', accountLogin: 'acme' }],
          available: [],
          plan: { ready: true, missing: noneMissing() },
        },
        onSwitch: () => (refuse ? HttpResponse.json({ error: 'switch_failed' }, { status: 500 }) : undefined),
      });
      renderSourceControl();

      const retry = await within(sourceControl()).findByRole('button', { name: 'Try again' });
      expect(calls.switches).toBe(1);
      expect(within(sourceControl()).getByText(/Couldn't set up GitHub on the app/)).toBeInTheDocument();
      refuse = false;
      await userEvent.click(retry);
      await waitFor(() => expect(calls.switches).toBe(2));
    });
  });

  describe('with an app connection the organization already has', () => {
    const withAvailable = (): GithubSwitchStatus => ({
      mode: 'legacy',
      switchedAt: null,
      connections: [],
      available: [{ id: 'conn-org', status: 'active', accountLogin: 'acme' }],
      plan: { ready: false, missing: { ...noneMissing(), app: true } },
    });

    it('uses it instead of installing the app, then lets the admin switch', async () => {
      const calls = serve({ githubStatus: legacyStatus, switchStatus: withAvailable() });
      renderSourceControl();

      await within(sourceControl()).findByText('GitHub app on acme');
      const existing = rowOf('GitHub app on acme');
      expect(
        within(existing).getByText(
          'Already connected to your organization through Mastra Connect. Use it here instead of installing the app again.',
        ),
      ).toBeInTheDocument();
      expect(
        within(rowOf('Switch to the GitHub app')).getByText(
          'Use a connection your organization already has, or install the GitHub app.',
        ),
      ).toBeInTheDocument();

      await userEvent.click(within(existing).getByRole('button', { name: 'Use the GitHub app on acme' }));

      await waitFor(() => expect(within(sourceControl()).queryByText('GitHub app on acme')).not.toBeInTheDocument());
      expect(calls.uses).toEqual([{ connectionId: 'conn-org' }]);
      expect(calls.sessions).toEqual([]);
      expect(
        within(rowOf('GitHub')).getByText('Pushes branches, opens pull requests and reviews them. Installed on acme.'),
      ).toBeInTheDocument();
      expect(within(rowOf('Switch to the GitHub app')).getByRole('button', { name: 'Switch' })).toBeEnabled();
      expect(calls.switches).toBe(0);
    });

    it('says so when the connection is no longer available, and keeps offering the app', async () => {
      const calls = serve({
        githubStatus: legacyStatus,
        switchStatus: withAvailable(),
        onUse: () => HttpResponse.json({ error: 'connection_not_found' }, { status: 404 }),
      });
      renderSourceControl();

      await userEvent.click(await within(sourceControl()).findByRole('button', { name: 'Use the GitHub app on acme' }));

      expect(await screen.findByText('That connection is no longer available.')).toBeInTheDocument();
      expect(calls.uses).toEqual([{ connectionId: 'conn-org' }]);
      expect(within(rowOf('GitHub')).getByText(/Not installed\./)).toBeInTheDocument();
      expect(within(rowOf('Switch to the GitHub app')).getByRole('button', { name: 'Switch' })).toBeDisabled();
    });
  });
});
