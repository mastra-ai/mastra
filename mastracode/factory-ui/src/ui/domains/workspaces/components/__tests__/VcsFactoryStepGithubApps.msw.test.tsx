/**
 * Onboarding sets an org admin's GitHub up on the GitHub app on Connect, not
 * the legacy app. Drives the real services and React Query stack; only the
 * network (and the Nango popup) is mocked.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../../../e2e/ui/render';
import type { GithubStatus } from '../../services/github';
import type { GithubSwitchMissing, GithubSwitchStatus } from '../../services/githubApps';
import { VcsFactoryStep } from '../VcsFactoryStep';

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
const APP = 'GitHub app';
const ROW = 'GitHub';
const CONNECT = 'Connect GitHub';
const LEGACY = 'Repositories, branches, and pull requests.';
const ROLE = 'Pushes branches, opens pull requests and reviews them.';

const repo = {
  id: 99,
  fullName: 'acme/api',
  name: 'api',
  owner: 'acme',
  defaultBranch: 'main',
  private: true,
  installationId: 900,
  installationStorageId: 'inst-900',
  repositoryStorageId: 'repo-99',
};

const noneMissing = (): GithubSwitchMissing => ({ app: false, accounts: [], repositories: [], unreadable: [] });

const notConnected: GithubStatus = {
  enabled: true,
  mode: 'legacy',
  connected: false,
  installations: [],
  reason: 'not_connected',
};

interface World {
  githubStatus: GithubStatus;
  switchStatus: GithubSwitchStatus | 'forbidden';
  /** Answers the switch POST; defaults to switching. */
  onSwitch?: () => Response;
}

const activeApp = () => ({ id: 'conn-github', status: 'active' as const, accountLogin: 'acme' });

/** Serves the app as installed once its connect session finishes, as the Platform would. */
function serve(world: World) {
  const calls = { switches: 0, switchReads: 0, sessions: [] as string[], repoReads: 0, uses: [] as unknown[] };
  let installed = false;
  const currentSwitchStatus = (): GithubSwitchStatus | 'forbidden' => {
    const stored = world.switchStatus;
    if (stored === 'forbidden' || stored.mode === 'connect') return stored;
    const connections = installed && stored.connections.length === 0 ? [activeApp()] : stored.connections;
    const app = !connections.some(connection => connection.status === 'active');
    const missing = { ...(stored.plan?.missing ?? noneMissing()), app };
    const ready =
      !app && missing.accounts.length === 0 && missing.repositories.length === 0 && missing.unreadable.length === 0;
    return { ...stored, connections, plan: { ...stored.plan, ready, missing } };
  };
  server.use(
    http.get(`${TEST_BASE_URL}/web/github/status`, () => HttpResponse.json(world.githubStatus)),
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, user: { userId: 'user-1', organizationId: 'org_1' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/github/repos`, () => {
      calls.repoReads += 1;
      return HttpResponse.json({ repos: [repo] });
    }),
    http.get(SWITCH_URL, () => {
      calls.switchReads += 1;
      const status = currentSwitchStatus();
      return status === 'forbidden'
        ? HttpResponse.json({ error: 'organization_admin_required' }, { status: 403 })
        : HttpResponse.json(status);
    }),
    http.post(SWITCH_URL, () => {
      calls.switches += 1;
      if (world.onSwitch) return world.onSwitch();
      world.switchStatus = { mode: 'connect', switchedAt: 1, connections: [], available: [] };
      world.githubStatus = {
        ...world.githubStatus,
        mode: 'connect',
        connected: true,
        reason: 'ready',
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
      const stored = world.switchStatus;
      const used = stored === 'forbidden' ? undefined : stored.available.find(c => c.id === body.connectionId);
      if (stored === 'forbidden' || !used) return HttpResponse.json({ error: 'connection_not_found' }, { status: 404 });
      world.switchStatus = {
        ...stored,
        connections: [...stored.connections, used],
        available: stored.available.filter(connection => connection !== used),
      };
      return HttpResponse.json({ linked: true });
    }),
    http.post(`${TEST_BASE_URL}/web/integrations/platform/:provider/connect-session`, ({ params }) => {
      const provider = String(params.provider);
      calls.sessions.push(provider);
      return HttpResponse.json(
        {
          connectionId: `conn-${provider}`,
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
      if (provider === 'github') installed = true;
      return HttpResponse.json({
        connections: [{ id: `conn-${provider}`, integrationId: provider, status: 'active', accountLabel: 'acme' }],
      });
    }),
  );
  return calls;
}

function renderStep() {
  return renderWithProviders(
    <MemoryRouter initialEntries={['/onboarding']}>
      <VcsFactoryStep
        githubRedirecting={false}
        onDismissGithubCallback={vi.fn()}
        onConnect={vi.fn()}
        onManageConnection={vi.fn()}
        onContinue={vi.fn()}
      />
    </MemoryRouter>,
  );
}

const appRow = (name: string) => {
  const row = screen.getByRole('heading', { name }).closest<HTMLElement>('.group\\/onboarding-connection');
  if (!row) throw new Error(`${name} row is missing`);
  return row;
};

describe('Onboarding GitHub on the GitHub app', () => {
  beforeEach(() => {
    authCalls.length = 0;
  });

  it('installs the app, then switches the org on its own and lists its repositories', async () => {
    const calls = serve({
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [],
        available: [],
        plan: { ready: false, missing: noneMissing() },
      },
    });
    renderStep();
    const user = userEvent.setup();

    expect(await screen.findByRole('heading', { name: ROW })).toBeInTheDocument();
    expect(within(appRow(ROW)).getByText(ROLE)).toBeVisible();
    // Nothing switches before the app is in, and the legacy app is never offered.
    expect(screen.queryByText(LEGACY)).not.toBeInTheDocument();
    expect(calls.switches).toBe(0);
    expect(calls.repoReads).toBe(0);

    const connect = within(appRow(ROW)).getByRole('button', { name: CONNECT });
    expect(connect).toHaveTextContent(CONNECT);
    await user.click(connect);

    expect(await screen.findByRole('checkbox', { name: 'acme/api' })).toBeInTheDocument();
    expect(calls.sessions).toEqual(['github']);
    expect(authCalls).toEqual(['github']);
    expect(calls.switches).toBe(1);
    expect(screen.queryByText(ROLE)).not.toBeInTheDocument();
    // Manage opens the app's connection in the Factory's Platform project.
    await waitFor(() =>
      expect(screen.getByRole('link', { name: `Manage ${APP} connection` })).toHaveAttribute(
        'href',
        'https://projects.mastra.ai/orgs/org_1/projects/proj_1/settings/connect/conn-github',
      ),
    );
    expect(screen.queryByRole('button', { name: 'Manage access' })).not.toBeInTheDocument();
  });

  it('uses an app connection the org already has instead of installing the app, then switches on its own', async () => {
    const calls = serve({
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [],
        available: [{ id: 'conn-org', status: 'active', accountLogin: 'acme' }],
        plan: { ready: false, missing: noneMissing() },
      },
    });
    renderStep();
    const user = userEvent.setup();

    await screen.findByRole('heading', { name: `${APP} on acme` });
    const existing = appRow(`${APP} on acme`);
    expect(
      within(existing).getByText(
        'Already connected to your organization through Mastra Connect. Use it here instead of installing the app again.',
      ),
    ).toBeVisible();
    expect(calls.switches).toBe(0);

    await user.click(within(existing).getByRole('button', { name: `Use the ${APP} on acme` }));

    expect(await screen.findByRole('checkbox', { name: 'acme/api' })).toBeInTheDocument();
    expect(calls.uses).toEqual([{ connectionId: 'conn-org' }]);
    expect(calls.sessions).toEqual([]);
    expect(authCalls).toEqual([]);
    expect(calls.switches).toBe(1);
  });

  // Switching moves every project in the org and can't be undone, so an org with anything on the legacy app
  // switches only once the admin confirms. Its legacy installation isn't offered or used here any more.
  // A suspended legacy installation isn't listed in status, but the switch still moves the projects linked
  // through it, as the plan says.
  const listed = [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization' as const }];
  for (const [label, legacy, moving] of [
    ['connected', { connected: true, reason: 'ready' as const, installations: listed }, undefined],
    ['disconnected', { installations: listed }, undefined],
    ['suspended', { installations: [] }, true],
  ] as const) {
    it(`asks an org with a ${label} legacy installation to confirm the switch, and never offers the legacy app`, async () => {
      const calls = serve({
        githubStatus: { ...notConnected, ...legacy, installations: [...legacy.installations] },
        switchStatus: {
          mode: 'legacy',
          switchedAt: null,
          connections: [activeApp()],
          available: [],
          plan: { ready: true, missing: noneMissing(), ...(moving ? { moving } : {}) },
        },
      });
      renderStep();
      const user = userEvent.setup();

      await screen.findByRole('heading', { name: `Switch to the ${APP}` });
      const switchRow = appRow(`Switch to the ${APP}`);
      expect(screen.queryByText(LEGACY)).not.toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: 'acme/api' })).not.toBeInTheDocument();
      expect(calls.repoReads).toBe(0);
      expect(calls.switches).toBe(0);

      await user.click(within(switchRow).getByRole('button', { name: 'Switch' }));
      const dialog = await screen.findByRole('dialog', { name: `Switch GitHub to the ${APP}?` });
      expect(calls.switches).toBe(0);
      await user.click(within(dialog).getByRole('button', { name: 'Switch' }));

      expect(await screen.findByRole('checkbox', { name: 'acme/api' })).toBeInTheDocument();
      expect(calls.switches).toBe(1);
    });
  }

  it('lists what else stands in the way, and does not switch until it is cleared', async () => {
    const calls = serve({
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [activeApp()],
        available: [],
        plan: {
          ready: false,
          missing: {
            ...noneMissing(),
            accounts: [{ accountLogin: 'globex' }],
          },
        },
      },
    });
    renderStep();

    const blockers = await screen.findByRole('list', { name: 'Before Factory can use the app' });
    expect(within(blockers).getByText(`Install the ${APP} on globex`)).toBeInTheDocument();
    expect(calls.switches).toBe(0);
  });

  it('says so when the switch fails, and switches when asked to try again', async () => {
    const world: World = {
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [activeApp()],
        available: [],
        plan: { ready: true, missing: noneMissing() },
      },
      onSwitch: () => HttpResponse.json({ error: 'switch_failed', message: 'Platform is down' }, { status: 502 }),
    };
    const calls = serve(world);
    renderStep();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't set up GitHub on the app");
    expect(calls.switches).toBe(1);
    expect(screen.queryByRole('checkbox', { name: 'acme/api' })).not.toBeInTheDocument();

    // The next attempt goes through the default handler, which switches.
    world.onSwitch = undefined;
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('checkbox', { name: 'acme/api' })).toBeInTheDocument();
    expect(calls.switches).toBe(2);
  });

  it('shows GitHub connected when the org switched after its status was read', async () => {
    serve({
      githubStatus: notConnected,
      switchStatus: { mode: 'connect', switchedAt: 1, connections: [], available: [] },
    });
    // The first status read predates the switch; every read after it sees the org on the app.
    let statusReads = 0;
    server.use(
      http.get(`${TEST_BASE_URL}/web/github/status`, () => {
        statusReads += 1;
        return HttpResponse.json(
          statusReads === 1
            ? notConnected
            : {
                ...notConnected,
                mode: 'connect',
                connected: true,
                reason: 'ready',
                platformProjectId: 'proj_1',
                installations: [
                  {
                    installationId: 900,
                    accountLogin: 'acme',
                    accountType: 'Organization',
                    connectionId: 'conn-github',
                  },
                ],
              },
        );
      }),
    );
    renderStep();

    expect(await screen.findByRole('checkbox', { name: 'acme/api' })).toBeInTheDocument();
    expect(statusReads).toBeGreaterThan(1);
    expect(screen.queryByText('An organization admin connects GitHub for Factory.')).not.toBeInTheDocument();
  });

  it('tells a member who may not switch the org that an admin connects GitHub, and never offers the legacy app', async () => {
    const calls = serve({ githubStatus: notConnected, switchStatus: 'forbidden' });
    renderStep();

    await screen.findByRole('heading', { name: ROW });
    const row = appRow(ROW);
    expect(within(row).getByText('An organization admin connects GitHub for Factory.')).toBeInTheDocument();
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText(LEGACY)).not.toBeInTheDocument();
    expect(screen.queryByText(ROLE)).not.toBeInTheDocument();
    expect(calls.switches).toBe(0);
  });
});
