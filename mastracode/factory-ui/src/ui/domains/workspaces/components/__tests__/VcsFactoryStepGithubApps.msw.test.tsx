/**
 * Onboarding sets an org admin's GitHub up on the two Mastra Factory apps, not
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
const REASON = /GitHub doesn't let an app approve its own pull requests, so Factory uses two/;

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

const noneMissing = (): GithubSwitchMissing => ({ apps: [], accounts: [], repositories: [], unreadable: [] });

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

const activeApp = (app: 'factory-github' | 'factory-reviews-github') => ({
  id: `conn-${app}`,
  app,
  status: 'active' as const,
  accountLogin: 'acme',
});

/** Serves both apps as installed once their connect sessions finish, as the Platform would. */
function serve(world: World) {
  const calls = { switches: 0, switchReads: 0, sessions: [] as string[], repoReads: 0 };
  const installed = new Set<'factory-github' | 'factory-reviews-github'>();
  const currentSwitchStatus = (): GithubSwitchStatus | 'forbidden' => {
    const stored = world.switchStatus;
    if (stored === 'forbidden' || stored.mode === 'connect') return stored;
    const connections = [
      ...stored.connections,
      ...[...installed].filter(app => !stored.connections.some(connection => connection.app === app)).map(activeApp),
    ];
    const apps = (['factory-github', 'factory-reviews-github'] as const).filter(
      app => !connections.some(connection => connection.app === app && connection.status === 'active'),
    );
    const missing = { ...(stored.plan?.missing ?? noneMissing()), apps };
    const ready = Object.values(missing).every(list => list.length === 0);
    return { ...stored, connections, plan: { ready, missing } };
  };
  server.use(
    http.get(`${TEST_BASE_URL}/web/github/status`, () => HttpResponse.json(world.githubStatus)),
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
      world.switchStatus = { mode: 'connect', switchedAt: 1, connections: [] };
      world.githubStatus = {
        ...world.githubStatus,
        mode: 'connect',
        connected: true,
        reason: 'ready',
        installations: [{ installationId: 900, accountLogin: 'acme', accountType: 'Organization' }],
      };
      return HttpResponse.json({ switched: true, mode: 'connect', switchedAt: 1 });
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
      if (provider === 'factory-github' || provider === 'factory-reviews-github') installed.add(provider);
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
        onSelectRepository={vi.fn()}
      />
    </MemoryRouter>,
  );
}

const appRow = (name: string) => {
  const row = screen.getByRole('heading', { name }).closest<HTMLElement>('.group\\/onboarding-connection');
  if (!row) throw new Error(`${name} row is missing`);
  return row;
};

describe('Onboarding GitHub on the Mastra Factory apps', () => {
  beforeEach(() => {
    authCalls.length = 0;
  });

  it('installs both apps, then switches the org on its own and lists its repositories', async () => {
    const calls = serve({
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [],
        plan: { ready: false, missing: noneMissing() },
      },
    });
    renderStep();
    const user = userEvent.setup();

    expect(await screen.findByText(REASON)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect GitHub' })).not.toBeInTheDocument();
    expect(
      within(appRow('Mastra Factory GitHub app')).getByText('Pushes branches and opens pull requests.'),
    ).toBeVisible();
    expect(
      within(appRow('Mastra Factory Reviews GitHub app')).getByText("Reviews and approves Factory's pull requests."),
    ).toBeVisible();

    await user.click(
      within(appRow('Mastra Factory GitHub app')).getByRole('button', {
        name: 'Install the Mastra Factory GitHub app',
      }),
    );
    await waitFor(() =>
      expect(
        within(appRow('Mastra Factory GitHub app')).getByText(
          'Pushes branches and opens pull requests. Installed on acme.',
        ),
      ).toBeInTheDocument(),
    );
    // One app isn't enough: nothing switches, and the legacy app is never offered.
    expect(calls.switches).toBe(0);
    expect(calls.repoReads).toBe(0);

    await user.click(
      within(appRow('Mastra Factory Reviews GitHub app')).getByRole('button', {
        name: 'Install the Mastra Factory Reviews GitHub app',
      }),
    );

    expect(await screen.findByRole('radio', { name: 'acme/api' })).toBeInTheDocument();
    expect(calls.sessions).toEqual(['factory-github', 'factory-reviews-github']);
    expect(authCalls).toEqual(['factory-github', 'factory-reviews-github']);
    expect(calls.switches).toBe(1);
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Manage Mastra Factory GitHub app connection' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Manage access' })).not.toBeInTheDocument();
  });

  // Switching moves every project in the org and can't be undone, so an org already on the legacy app only
  // switches from Settings, after confirming. Onboarding keeps its working connection, even with both apps in.
  it('lets an org already on the legacy app pick a repository, and never switches it', async () => {
    const calls = serve({
      githubStatus: {
        ...notConnected,
        connected: true,
        reason: 'ready',
        installations: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization' }],
      },
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [activeApp('factory-github'), activeApp('factory-reviews-github')],
        plan: { ready: true, missing: noneMissing() },
      },
    });
    renderStep();

    const choice = await screen.findByRole('radio', { name: 'acme/api' });
    await userEvent.click(choice);

    expect(choice).toBeChecked();
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    expect(calls.switchReads).toBe(0);
    expect(calls.switches).toBe(0);
  });

  it('offers the legacy app, not the apps, to an org whose legacy installation is disconnected', async () => {
    const calls = serve({
      githubStatus: {
        ...notConnected,
        installations: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization' }],
      },
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [activeApp('factory-github'), activeApp('factory-reviews-github')],
        plan: { ready: true, missing: noneMissing() },
      },
    });
    renderStep();

    expect(await screen.findByRole('button', { name: 'Connect GitHub' })).toBeInTheDocument();
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    expect(calls.switchReads).toBe(0);
    expect(calls.switches).toBe(0);
  });

  it('lists what else stands in the way, and does not switch until it is cleared', async () => {
    const calls = serve({
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [activeApp('factory-github'), activeApp('factory-reviews-github')],
        plan: {
          ready: false,
          missing: {
            ...noneMissing(),
            accounts: [{ accountLogin: 'globex', apps: ['factory-reviews-github'] }],
          },
        },
      },
    });
    renderStep();

    const blockers = await screen.findByRole('list', { name: 'Before Factory can use the apps' });
    expect(within(blockers).getByText('Install the Mastra Factory Reviews GitHub app on globex')).toBeInTheDocument();
    expect(calls.switches).toBe(0);
  });

  it('says so when the switch fails, and switches when asked to try again', async () => {
    const world: World = {
      githubStatus: notConnected,
      switchStatus: {
        mode: 'legacy',
        switchedAt: null,
        connections: [activeApp('factory-github'), activeApp('factory-reviews-github')],
        plan: { ready: true, missing: noneMissing() },
      },
      onSwitch: () => HttpResponse.json({ error: 'switch_failed', message: 'Platform is down' }, { status: 502 }),
    };
    const calls = serve(world);
    renderStep();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't set up GitHub on the apps");
    expect(calls.switches).toBe(1);
    expect(screen.queryByRole('radio', { name: 'acme/api' })).not.toBeInTheDocument();

    // The next attempt goes through the default handler, which switches.
    world.onSwitch = undefined;
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('radio', { name: 'acme/api' })).toBeInTheDocument();
    expect(calls.switches).toBe(2);
  });

  it('connects the legacy app as before for a member who may not switch the org', async () => {
    const calls = serve({ githubStatus: notConnected, switchStatus: 'forbidden' });
    renderStep();

    expect(await screen.findByRole('button', { name: 'Connect GitHub' })).toBeInTheDocument();
    expect(screen.queryByText(REASON)).not.toBeInTheDocument();
    expect(calls.switches).toBe(0);
  });
});
