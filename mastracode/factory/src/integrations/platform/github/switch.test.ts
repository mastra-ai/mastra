import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBoardRegistry } from '../../../boards/registry.js';
import { fakeRouteAuth } from '../../../routes/test-utils.js';
import type { TestAuthUser } from '../../../routes/test-utils.js';
import type { IntegrationContext } from '../../base.js';
import { GithubReconcileWorker } from '../../github/reconcile-worker.js';
import { listPullRequestSubscriptionsForWebhook, subscribeToPullRequest } from '../../github/subscriptions.js';
import type { GithubSubscriptionStorage } from '../../github/subscriptions.js';
import { buildPlatformConnectRoutes } from '../connect/routes.js';
import { startFakePlatform } from '../foundation/test-utils.js';
import type { FakePlatform } from '../foundation/test-utils.js';
import { createPlatformStorageForTests, mountApiRoutes } from '../test-utils.js';
import { FACTORY_GITHUB_PROVIDER_KEY } from './connect-events.js';
import { PlatformGithubIntegration } from './integration.js';
import { PlatformGithubModes } from './mode.js';
import type { PlatformGithubModeStorage } from './mode.js';
import { ownedScans, planGithubSwitch } from './switch.js';
import { startFakeGithub } from './test-utils.js';

const FUTURE = '2099-01-01T00:00:00.000Z';

interface AppInstall {
  installationId: number;
  account: string;
  /** GitHub repository ids the installation reaches. */
  repositories: number[];
}

/**
 * An org on the legacy GitHub App with installation 7 on `acme`, whose
 * repository 101 (`acme/app`) is linked to a project, and the Connect GitHub
 * App installed as the options say.
 */
async function setup(
  options: {
    github?: AppInstall | null;
    admin?: boolean;
  } = {},
) {
  const platform: FakePlatform = await startFakePlatform();
  const github = await startFakeGithub();
  const apps: Record<string, AppInstall | null> = {
    'tok-github':
      options.github === undefined
        ? { installationId: 900, account: 'acme', repositories: [101, 102] }
        : options.github,
  };
  const addApp = (id: string, integrationId: string, token: string, app: AppInstall | null) => {
    if (!app) return;
    platform.orgConnections.push({ id, integrationId, status: 'active', accountLabel: app.account });
    platform.linked.add(id);
    platform.credentials.set(id, { type: 'oauth2', accessToken: token, expiresAt: FUTURE });
    platform.contexts.set(id, { connection_config: { installation_id: String(app.installationId) }, metadata: null });
  };
  addApp('conn-github', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github', apps['tok-github']);
  github.route = request => {
    if (request.method !== 'GET' || request.path !== '/installation/repositories') return undefined;
    const app = apps[request.token ?? ''];
    if (!app) return { status: 401, body: { message: 'Bad credentials' } };
    return {
      status: 200,
      body: {
        total_count: app.repositories.length,
        repositories: app.repositories.map(id => ({
          id,
          full_name: `${app.account}/repo-${id}`,
          owner: { login: app.account, type: 'Organization' },
        })),
      },
    };
  };

  const seed = await createPlatformStorageForTests();
  const generic = seed.integrations.forIntegration('github');
  const sourceControl = seed.sourceControl.forIntegration('github');
  const integration = new PlatformGithubIntegration({ connect: platform.connect(), githubApiUrl: github.baseUrl });
  integration.initialize?.({ storage: generic });
  integration.versionControl.initialize({ storage: sourceControl });

  const projects: Record<string, string> = {};
  for (const name of ['proj-1', 'proj-2']) {
    projects[name] = (await seed.projects.create({ orgId: 'org-1', userId: 'admin-1', input: { name } })).id;
  }
  const legacy = await sourceControl.installations.upsert({
    orgId: 'org-1',
    connectedByUserId: 'admin-1',
    externalId: '7',
    accountName: 'acme',
    accountType: 'Organization',
  });
  const linkRepository = async (installationId: string, externalId: string, slug: string, project = 'proj-1') => {
    const repository = await sourceControl.repositories.upsert({
      orgId: 'org-1',
      input: { installationId, externalId, slug, defaultBranch: 'main' },
    });
    const factoryProjectId = projects[project]!;
    const existing = (await sourceControl.connections.list({ orgId: 'org-1', factoryProjectId })).find(
      candidate => candidate.installationId === installationId,
    );
    const connection =
      existing ??
      (await sourceControl.connections.create({
        orgId: 'org-1',
        factoryProjectId,
        installationId,
        createdByUserId: 'admin-1',
      }));
    const link = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: connection.id,
      repositoryId: repository.id,
      createdByUserId: 'admin-1',
      sandboxProvider: 'stub',
      sandboxWorkdir: '/work',
    });
    return { repository, connection, link };
  };
  const linked = await linkRepository(legacy.id, '101', 'acme/app');

  const emitAudit = vi.fn(async () => {});
  const context = {
    auth: {
      enabled: () => true,
      ensureUser: vi.fn(async () => ({ workosId: 'admin-1', organizationId: 'org-1' })),
      tenant: () => ({ orgId: 'org-1', userId: 'admin-1' }),
      isOrganizationAdmin: vi.fn(async () => options.admin ?? true),
    },
    hooks: { emitAudit },
    sandbox: { enabled: true, provider: 'stub' },
    storage: { generic, sourceControl, projects: seed.projects },
    factoryStorage: seed.storage,
    runtime: { configVersion: 'test-rules', workItems: seed.workItems, boards: createBoardRegistry() },
    controller: {},
    stateSigner: {},
    baseUrl: 'https://factory.example',
  } as unknown as IntegrationContext;
  integration.workers(context);
  const app = new Hono();
  mountApiRoutes(app as never, integration.routes(context));
  const modes = new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage, { cacheTtlMs: 0 });

  return {
    platform,
    github,
    seed,
    sourceControl,
    legacy,
    linked,
    linkRepository,
    projects,
    emitAudit,
    modes,
    generic,
    /** What each app token reaches on GitHub; null makes GitHub refuse it. */
    apps,
    /** Installs an app on another account, as its own connection, through a session `orgId` started. */
    install: async (id: string, integrationId: string, token: string, install: AppInstall, orgId = 'org-1') => {
      apps[token] = install;
      addApp(id, integrationId, token, install);
      const [provider] = integration.platformConnectProviders();
      await provider!.onConnectSession!({ orgId, connectionId: id });
    },
    /** Adds an org connection made through Mastra Connect elsewhere, not linked to the Factory project. */
    addOrgConnection: (
      id: string,
      token: string,
      install: AppInstall,
      fields: { integrationId?: string; status?: string; resourceId?: string } = {},
    ) => {
      apps[token] = install;
      platform.orgConnections.push({
        id,
        integrationId: fields.integrationId ?? FACTORY_GITHUB_PROVIDER_KEY,
        status: fields.status ?? 'active',
        accountLabel: install.account,
        resourceId: fields.resourceId ?? null,
      });
      platform.credentials.set(id, { type: 'oauth2', accessToken: token, expiresAt: FUTURE });
      platform.contexts.set(id, {
        connection_config: { installation_id: String(install.installationId) },
        metadata: null,
      });
    },
    useConnection: (body: unknown) =>
      app.request('/web/integrations/platform/github/switch/connections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    /** The shared Platform connect routes, as `user` of their org, an admin unless `admins` leaves them out. */
    connectRoutes: (user: TestAuthUser, admins: readonly string[] = [user.workosId]) => {
      const routes = new Hono();
      routes.use('*', async (c, next) => {
        c.set('factoryAuthUser' as never, user as never);
        await next();
      });
      const auth = fakeRouteAuth({ isOrganizationAdmin: async (_orgId, userId) => admins.includes(userId) });
      mountApiRoutes(routes as never, buildPlatformConnectRoutes({ auth, providers: integration.platformConnectProviders() }));
      return routes;
    },
    status: () => app.request('/web/integrations/platform/github/switch'),
    githubStatus: () => app.request('/web/github/status'),
    switchApps: () => app.request('/web/integrations/platform/github/switch', { method: 'POST' }),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GitHub app switch', () => {
  // A new org has nothing linked to move, so only the missing app can hold the switch back.
  it('holds a new org with nothing linked until the app is installed', () => {
    expect(planGithubSwitch({ scans: [], legacy: [] })).toEqual({
      ready: false,
      missing: { app: true, accounts: [], repositories: [], unreadable: [] },
      installations: [],
      moves: [],
      moving: false,
    });
    const installed = planGithubSwitch({
      scans: [
        {
          connectionId: 'conn-github',
          installationId: 900,
          accountLogin: 'acme',
          accountType: 'Organization',
          repositoryIds: new Set(['101']),
        },
      ],
      legacy: [],
    });
    expect(installed.ready).toBe(true);
    expect(installed.moving).toBe(false);
    expect(installed.installations).toEqual([
      { accountLogin: 'acme', accountType: 'Organization', installationId: 900, connectionId: 'conn-github' },
    ]);
  });

  it('reports what blocks the switch while the app is not connected', async () => {
    const { status } = await setup({ github: null });
    const response = await status();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      mode: 'legacy',
      switchedAt: null,
      connections: [],
      plan: {
        ready: false,
        missing: {
          app: true,
          accounts: [{ accountLogin: 'acme' }],
          repositories: [{ slug: 'acme/app', githubRepositoryId: '101' }],
        },
      },
    });
  });

  // Status lists only usable legacy installations, so the admin's confirmation can't hang on it: a suspended
  // installation's linked repositories still move.
  it('says the switch moves projects linked through a stored legacy installation, whatever its state', () => {
    const legacy = [
      {
        installation: { id: 'inst-1', externalId: '7', accountName: 'acme' },
        linkedRepositories: [{ externalId: '101', slug: 'acme/app' }],
      },
    ] as unknown as Parameters<typeof planGithubSwitch>[0]['legacy'];
    expect(planGithubSwitch({ scans: [], legacy }).moving).toBe(true);
    const unlinked = legacy.map(row => ({ ...row, linkedRepositories: [] }));
    expect(planGithubSwitch({ scans: [], legacy: unlinked }).moving).toBe(false);
  });

  it('reports the connected app, and nothing in the way, once it reaches every linked repository', async () => {
    const { status } = await setup();
    expect(await (await status()).json()).toMatchObject({
      mode: 'legacy',
      connections: [{ id: 'conn-github', status: 'active' }],
      plan: { ready: true, missing: { app: false, accounts: [], repositories: [], unreadable: [] } },
    });
  });

  // Factory keeps a legacy installation row after the legacy app is uninstalled from its account.
  it('ignores a legacy installation with nothing linked, and switches without it', async () => {
    const { status, switchApps, sourceControl, modes } = await setup();
    const stale = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'admin-1',
      externalId: '8',
      accountName: 'globex',
      accountType: 'Organization',
    });

    expect(await (await status()).json()).toMatchObject({
      plan: { ready: true, missing: { app: false, accounts: [], repositories: [], unreadable: [] } },
    });
    expect((await switchApps()).status).toBe(200);
    expect((await modes.get('org-1')).installations?.map(installation => installation.accountLogin)).toEqual(['acme']);
    expect(await sourceControl.installations.get({ orgId: 'org-1', id: stale.id })).toMatchObject({ externalId: '8' });
  });

  it.each([
    ['the app is not connected', { github: null }, { app: true }],
    [
      'an account has no app installation',
      { github: { installationId: 900, account: 'other', repositories: [101] } },
      { accounts: [{ accountLogin: 'acme' }] },
    ],
    [
      'a linked repository is out of the app’s reach',
      { github: { installationId: 900, account: 'acme', repositories: [102] } },
      { repositories: [{ slug: 'acme/app', githubRepositoryId: '101' }] },
    ],
  ])('refuses and changes nothing when %s', async (_, options, missing) => {
    const { switchApps, sourceControl, legacy, modes } = await setup(options);
    const response = await switchApps();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'switch_preconditions_failed',
      plan: { ready: false, missing },
    });
    expect((await modes.get('org-1')).mode).toBe('legacy');
    expect(await sourceControl.installations.get({ orgId: 'org-1', id: legacy.id })).toMatchObject({ externalId: '7' });
  });

  it('is for org admins only', async () => {
    const { switchApps, status, modes, useConnection, addOrgConnection, platform } = await setup({
      admin: false,
      github: null,
    });
    addOrgConnection('conn-org', 'tok-org', { installationId: 900, account: 'acme', repositories: [101] });
    expect((await switchApps()).status).toBe(403);
    expect((await status()).status).toBe(403);
    expect((await useConnection({ connectionId: 'conn-org' })).status).toBe(403);
    expect((await modes.get('org-1')).mode).toBe('legacy');
    expect(platform.linked.has('conn-org')).toBe(false);
  });

  describe('using an app connection the org made elsewhere', () => {
    it('offers it, and links it to the Factory project so the switch can go ahead', async () => {
      const { status, useConnection, addOrgConnection, platform, switchApps, modes } = await setup({ github: null });
      addOrgConnection('conn-org', 'tok-org', { installationId: 900, account: 'acme', repositories: [101] });

      expect(await (await status()).json()).toMatchObject({
        connections: [],
        available: [{ id: 'conn-org', status: 'active', accountLogin: 'acme' }],
        plan: { ready: false, missing: { app: true } },
      });

      const response = await useConnection({ connectionId: 'conn-org' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ linked: true });
      expect(platform.linked.has('conn-org')).toBe(true);
      await expect(modes.connectionOwners(['conn-org'])).resolves.toEqual(new Map([['conn-org', 'org-1']]));

      expect(await (await status()).json()).toMatchObject({
        connections: [{ id: 'conn-org', status: 'active', accountLogin: 'acme' }],
        available: [],
        plan: { ready: true },
      });
      expect((await switchApps()).status).toBe(200);
    });

    it("offers only the org's active app connections, and refuses to link any other", async () => {
      const { status, useConnection, addOrgConnection, platform } = await setup({ github: null });
      const install = { installationId: 900, account: 'acme', repositories: [101] };
      addOrgConnection('conn-reauth', 'tok-1', install, { status: 'needs_reauth' });
      addOrgConnection('conn-linear', 'tok-2', install, { integrationId: 'linear' });
      addOrgConnection('conn-user', 'tok-3', install, { resourceId: 'user-1' });

      expect(await (await status()).json()).toMatchObject({ available: [] });
      for (const connectionId of ['conn-reauth', 'conn-linear', 'conn-user', 'conn-missing']) {
        const response = await useConnection({ connectionId });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'connection_not_found' });
      }
      expect(platform.requests.filter(request => request.method === 'POST')).toEqual([]);
      expect([...platform.linked]).toEqual([]);
    });

    it('stops offering a connection already linked to the project', async () => {
      const { status, useConnection } = await setup();
      expect(await (await status()).json()).toMatchObject({
        connections: [{ id: 'conn-github' }],
        available: [],
      });
      expect((await useConnection({ connectionId: 'conn-github' })).status).toBe(404);
    });

    it('never offers or links a connection another org owns', async () => {
      const { status, useConnection, addOrgConnection, platform, modes } = await setup({ github: null });
      addOrgConnection('conn-org', 'tok-org', { installationId: 900, account: 'acme', repositories: [101] });
      // org-2 made or chose it, and it was detached from the project since.
      await expect(modes.claimConnection('org-2', 'conn-org')).resolves.toBe(true);

      expect(await (await status()).json()).toMatchObject({ available: [] });
      expect((await useConnection({ connectionId: 'conn-org' })).status).toBe(404);
      expect(platform.linked.has('conn-org')).toBe(false);
      await expect(modes.connectionOwners(['conn-org'])).resolves.toEqual(new Map([['conn-org', 'org-2']]));
    });

    it('finishes on retry a connection whose link failed, or whose answer was lost', async () => {
      const { useConnection, addOrgConnection, platform, modes } = await setup({ github: null });
      addOrgConnection('conn-org', 'tok-org', { installationId: 900, account: 'acme', repositories: [101] });
      platform.linkReplies.set('conn-org', { status: 503, body: { title: 'unavailable' } });
      expect((await useConnection({ connectionId: 'conn-org' })).status).toBe(502);

      platform.linkReplies.delete('conn-org');
      expect((await useConnection({ connectionId: 'conn-org' })).status).toBe(200);
      expect(platform.linked.has('conn-org')).toBe(true);
      // Linked already: a retry after a lost answer still succeeds, without linking again.
      const links = platform.requests.filter(request => request.method === 'POST').length;
      expect((await useConnection({ connectionId: 'conn-org' })).status).toBe(200);
      expect(platform.requests.filter(request => request.method === 'POST').length).toBe(links);
      await expect(modes.connectionOwners(['conn-org'])).resolves.toEqual(new Map([['conn-org', 'org-1']]));
    });

    it('reports a link the platform refuses, and leaves the connection unlinked', async () => {
      const { useConnection, addOrgConnection, platform } = await setup({ github: null });
      addOrgConnection('conn-org', 'tok-org', { installationId: 900, account: 'acme', repositories: [101] });
      platform.linkReplies.set('conn-org', { status: 403, body: { title: 'forbidden', detail: 'No access' } });

      const response = await useConnection({ connectionId: 'conn-org' });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: 'link_failed' });
      expect(platform.linked.has('conn-org')).toBe(false);
    });

    it('rejects a request without a connection id', async () => {
      const { useConnection } = await setup();
      for (const body of [{}, { connectionId: '' }, { connectionId: 7 }]) {
        expect((await useConnection(body)).status).toBe(400);
      }
    });
  });

  it('re-points the installation in place, so bindings keep resolving, and sweeps once', async () => {
    const requestRun = vi.spyOn(GithubReconcileWorker.prototype, 'requestRun');
    const { switchApps, sourceControl, legacy, linked, modes, emitAudit } = await setup();

    const response = await switchApps();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ switched: true, mode: 'connect' });

    expect(await sourceControl.installations.get({ orgId: 'org-1', id: legacy.id })).toMatchObject({
      externalId: '900',
      accountName: 'acme',
    });
    expect(await sourceControl.repositories.findByExternalId({ orgId: 'org-1', externalId: '101' })).toMatchObject({
      id: linked.repository.id,
      installationId: legacy.id,
    });
    expect(await sourceControl.projectRepositories.get({ orgId: 'org-1', id: linked.link.id })).toMatchObject({
      connectionId: linked.connection.id,
      repositoryId: linked.repository.id,
    });
    const record = await modes.get('org-1');
    expect(record).toMatchObject({
      mode: 'connect',
      switchedBy: 'admin-1',
      installations: [
        {
          accountLogin: 'acme',
          installationId: 900,
          connectionId: 'conn-github',
          legacyInstallationIds: [7],
        },
      ],
    });
    await expect(modes.orgsForInstallation(900)).resolves.toEqual(['org-1']);
    expect(requestRun).toHaveBeenCalledTimes(1);
    expect(emitAudit).toHaveBeenCalledTimes(1);
    expect(emitAudit.mock.calls[0]).toMatchObject([
      {
        input: {
          action: 'factory.integration.github_apps_switched',
          targets: [{ type: 'github_installation', id: '900' }],
        },
      },
    ]);
  });

  it('answers a second switch with a no-op, and never switches back', async () => {
    const { switchApps, status, modes } = await setup();
    expect((await switchApps()).status).toBe(200);
    const switchedAt = (await modes.get('org-1')).switchedAt;

    const again = await switchApps();
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ switched: false, mode: 'connect', switchedAt });
    const report = await (await status()).json();
    expect(report).toMatchObject({ mode: 'connect', switchedAt });
    expect(report).not.toHaveProperty('plan');
  });

  it("reports the switched org's new installation, without re-creating the legacy one", async () => {
    const { switchApps, githubStatus, sourceControl, platform } = await setup();
    expect((await switchApps()).status).toBe(200);

    const response = await githubStatus();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      mode: 'connect',
      platformProjectId: platform.projectId,
      connected: true,
      installations: [
        { installationId: 900, accountLogin: 'acme', accountType: 'Organization', connectionId: 'conn-github' },
      ],
      userConnected: false,
    });
    expect(await sourceControl.installations.list({ orgId: 'org-1' })).toMatchObject([{ externalId: '900' }]);
    expect(platform.requests.some(request => request.path.startsWith('/v1/server/github'))).toBe(false);
  });

  it('picks up the accounts the app is installed on after the switch, like the legacy app does', async () => {
    const { switchApps, githubStatus, install, modes, github } = await setup();
    expect((await switchApps()).status).toBe(200);
    await install('conn-github-globex', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-globex', {
      installationId: 910,
      account: 'globex',
      repositories: [201],
    });
    await install('conn-github-initech', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-initech', {
      installationId: 920,
      account: 'initech',
      repositories: [301],
    });

    const response = await githubStatus();
    expect(response.status).toBe(200);
    expect((await response.json()).installations).toMatchObject([
      { installationId: 900, accountLogin: 'acme', connectionId: 'conn-github' },
      { installationId: 910, accountLogin: 'globex', connectionId: 'conn-github-globex' },
      { installationId: 920, accountLogin: 'initech', connectionId: 'conn-github-initech' },
    ]);
    expect((await modes.get('org-1')).installations).toMatchObject([
      { installationId: 900, connectionId: 'conn-github' },
      { installationId: 910, connectionId: 'conn-github-globex' },
      { installationId: 920, connectionId: 'conn-github-initech' },
    ]);
    await expect(modes.orgsForInstallation(910)).resolves.toEqual(['org-1']);

    // The apps are re-read at most every few minutes, not on every status check.
    const scans = () => github.calls('/installation/repositories', 'GET').length;
    const before = scans();
    expect((await githubStatus()).status).toBe(200);
    expect(scans()).toBe(before);
  });

  it("never records another org's installation when it picks up new ones", async () => {
    const { switchApps, githubStatus, install, modes } = await setup();
    expect((await switchApps()).status).toBe(200);
    // Every tenant sees the project's app connections; this one org-2's admin made.
    await install(
      'conn-github-globex',
      FACTORY_GITHUB_PROVIDER_KEY,
      'tok-github-globex',
      { installationId: 910, account: 'globex', repositories: [201] },
      'org-2',
    );

    const response = await githubStatus();
    expect(response.status).toBe(200);
    expect((await response.json()).installations.map((installation: { installationId: number }) => installation.installationId)).toEqual([900]);
    expect((await modes.get('org-1')).installations?.map(installation => installation.installationId)).toEqual([900]);
    await expect(modes.orgsForInstallation(910)).resolves.toEqual([]);
  });

  it("plans and switches with the org's own installations only, so another org's can't block or join it", async () => {
    const { status, switchApps, install, apps, modes, github } = await setup();
    await install(
      'conn-github-globex',
      FACTORY_GITHUB_PROVIDER_KEY,
      'tok-github-globex',
      { installationId: 910, account: 'globex', repositories: [201] },
      'org-2',
    );
    const broken = { installationId: 930, account: 'umbrella', repositories: [401] };
    await install('conn-github-umbrella', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-umbrella', broken, 'org-2');
    apps['tok-github-umbrella'] = null;

    const response = await status();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.connections.map((connection: { id: string }) => connection.id)).toEqual(['conn-github']);
    expect(body.plan).toMatchObject({
      ready: true,
      missing: { unreadable: [] },
      installations: [{ installationId: 900, accountLogin: 'acme' }],
    });

    expect((await switchApps()).status).toBe(200);
    expect((await modes.get('org-1')).installations?.map(installation => installation.installationId)).toEqual([900]);
    await expect(modes.orgsForInstallation(910)).resolves.toEqual([]);
    // Neither of org-2's installations was read: their accounts aren't org-1's.
    const scanned = new Set(github.calls('/installation/repositories', 'GET').map(call => call.token));
    expect(scanned).toEqual(new Set(['tok-github']));
  });

  it('keeps an installation another replica recorded when it picks up a new one', async () => {
    const { switchApps, status, githubStatus, install, modes } = await setup();
    expect((await switchApps()).status).toBe(200);
    expect((await status()).status).toBe(200);
    // Another replica records an account after this one cached the switched record.
    const switched = await modes.get('org-1');
    await modes.saveConnect('org-1', {
      switchedAt: switched.switchedAt!,
      installations: [
        ...(switched.installations ?? []),
        {
          accountLogin: 'hooli',
          installationId: 950,
          connectionId: 'conn-github-hooli',
        },
      ],
    });
    await install('conn-github-globex', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-globex', {
      installationId: 910,
      account: 'globex',
      repositories: [201],
    });

    expect((await githubStatus()).status).toBe(200);

    expect((await modes.get('org-1')).installations?.map(installation => installation.installationId)).toEqual([
      900, 950, 910,
    ]);
  });

  it('retries on the next load an account whose connection could not be read', async () => {
    const { switchApps, githubStatus, install, apps, modes } = await setup();
    expect((await switchApps()).status).toBe(200);
    const globex = { installationId: 910, account: 'globex', repositories: [201] };
    await install('conn-github-globex', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-globex', globex);
    apps['tok-github-globex'] = null;

    expect((await githubStatus()).status).toBe(200);
    expect((await modes.get('org-1')).installations?.map(installation => installation.installationId)).toEqual([900]);

    apps['tok-github-globex'] = globex;
    expect((await githubStatus()).status).toBe(200);
    expect((await modes.get('org-1')).installations?.map(installation => installation.installationId)).toEqual([
      900, 910,
    ]);
  });

  it('moves open pull request subscriptions to the new installation, so their threads keep waking', async () => {
    const { switchApps, generic, linked } = await setup();
    const subscriptions = generic as unknown as GithubSubscriptionStorage;
    const subscribe = (orgId: string, installationExternalId: string, changeRequestId: string) =>
      subscribeToPullRequest(
        {
          orgId,
          installationExternalId,
          projectRepositoryId: linked.link.id,
          repositoryExternalId: '101',
          repositorySlug: 'acme/app',
          changeRequestId,
          sessionId: `session-${orgId}-${changeRequestId}`,
          ownerId: 'admin-1',
          resourceId: 'resource-1',
          threadId: `thread-${changeRequestId}`,
          source: 'factory-pr-create',
        },
        subscriptions,
      );
    await subscribe('org-1', '7', '5');
    // Another org's subscription on the same legacy installation is theirs to move.
    await subscribe('org-2', '7', '5');

    expect((await switchApps()).status).toBe(200);

    const target = (installationExternalId: string) =>
      listPullRequestSubscriptionsForWebhook(
        { installationExternalId, repositoryExternalId: '101', changeRequestId: '5' },
        undefined,
        subscriptions,
      );
    expect((await target('900')).map(row => [row.orgId, row.data.installationExternalId])).toEqual([['org-1', '900']]);
    expect((await target('7')).map(row => row.orgId)).toEqual(['org-2']);
  });

  it("moves an account's links and pull request subscriptions to its reinstalled app's installation", async () => {
    const { switchApps, githubStatus, install, generic, linked, sourceControl, modes } = await setup();
    const subscriptions = generic as unknown as GithubSubscriptionStorage;
    await subscribeToPullRequest(
      {
        orgId: 'org-1',
        installationExternalId: '7',
        projectRepositoryId: linked.link.id,
        repositoryExternalId: '101',
        repositorySlug: 'acme/app',
        changeRequestId: '5',
        sessionId: 'session-5',
        ownerId: 'admin-1',
        resourceId: 'resource-1',
        threadId: 'thread-5',
        source: 'factory-pr-create',
      },
      subscriptions,
    );
    expect((await switchApps()).status).toBe(200);

    // The app is reinstalled on acme: GitHub gives it a new installation.
    await install('conn-github-acme', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-acme', {
      installationId: 910,
      account: 'acme',
      repositories: [101],
    });
    expect((await githubStatus()).status).toBe(200);

    expect((await modes.get('org-1')).installations?.map(installation => installation.installationId)).toEqual([
      910,
    ]);
    const rows = await sourceControl.installations.list({ orgId: 'org-1' });
    expect(rows.map(row => row.externalId)).toEqual(['910']);
    expect(rows[0]!.id).toBe(linked.connection.installationId);
    const target = (installationExternalId: string) =>
      listPullRequestSubscriptionsForWebhook(
        { installationExternalId, repositoryExternalId: '101', changeRequestId: '5' },
        undefined,
        subscriptions,
      );
    expect((await target('910')).map(row => row.orgId)).toEqual(['org-1']);
    expect(await target('900')).toEqual([]);
  });

  it("moves a reinstalled account's links once a conflict that held the move back is cleared", async () => {
    const { switchApps, githubStatus, install, linked, linkRepository, sourceControl, modes } = await setup();
    expect((await switchApps()).status).toBe(200);
    // The project is also linked through a row for the new installation, so the move would link it twice.
    const duplicate = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'admin-1',
      externalId: '910',
      accountName: 'acme',
      accountType: 'Organization',
    });
    const conflicting = await linkRepository(duplicate.id, '102', 'acme/docs');
    await install('conn-github-acme', FACTORY_GITHUB_PROVIDER_KEY, 'tok-github-acme', {
      installationId: 910,
      account: 'acme',
      repositories: [101, 102],
    });
    const recorded = async () => (await modes.get('org-1')).installations?.map(installation => installation.installationId);

    expect((await githubStatus()).status).toBe(200);
    // Kept, so the next refresh can still move it.
    expect(await recorded()).toEqual([900, 910]);
    expect((await sourceControl.installations.get({ orgId: 'org-1', id: linked.connection.installationId }))?.externalId).toBe(
      '900',
    );

    // An admin clears the duplicate, and the apps are next re-read.
    await sourceControl.projectRepositories.unlink({ orgId: 'org-1', id: conflicting.link.id });
    await sourceControl.connections.delete({ orgId: 'org-1', id: conflicting.connection.id });
    const later = Date.now() + 6 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect((await githubStatus()).status).toBe(200);

    expect(await recorded()).toEqual([910]);
    const rows = await sourceControl.installations.list({ orgId: 'org-1' });
    expect(rows.map(row => row.externalId)).toEqual(['910']);
    expect((await sourceControl.connections.list({ orgId: 'org-1', factoryProjectId: linked.connection.factoryProjectId }))
      .map(connection => connection.installationId)).toEqual([rows[0]!.id]);
  });

  it("keeps a recorded connection's reinstall on the same account, even unclaimed, and nothing else unclaimed", () => {
    const recorded = [{ accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' }];
    const scan = (connectionId: string, installationId: number, accountLogin: string) => ({
      connectionId,
      installationId,
      accountLogin,
      accountType: 'Organization',
      repositoryIds: new Set<string>(),
    });

    expect(
      ownedScans({
        scans: [scan('conn-github', 910, 'Acme'), scan('conn-github', 920, 'globex'), scan('conn-other', 930, 'acme')],
        claimed: new Set(),
        legacy: [],
        recorded,
      }).map(owned => owned.installationId),
    ).toEqual([910]);
  });

  it("lists and reconnects only an org's own app connections, and only an admin connects or reconnects", async () => {
    const { install, connectRoutes, platform, switchApps } = await setup();
    await install('conn-org-1', FACTORY_GITHUB_PROVIDER_KEY, 'tok-org-1', { installationId: 910, account: 'globex', repositories: [201] });
    await install('conn-org-2', FACTORY_GITHUB_PROVIDER_KEY, 'tok-org-2', { installationId: 920, account: 'initech', repositories: [301] }, 'org-2');
    const admin1 = connectRoutes({ workosId: 'admin-1', organizationId: 'org-1' });
    const admin2 = connectRoutes({ workosId: 'admin-2', organizationId: 'org-2' });
    const ids = async (routes: Hono) =>
      ((await (await routes.request('/web/integrations/platform/github/connections')).json()) as {
        connections: Array<{ id: string }>;
      }).connections.map(connection => connection.id);
    const reconnect = (routes: Hono, id: string) =>
      routes.request(`/web/integrations/platform/github/connections/${id}/reconnect-session`, { method: 'POST' });

    // conn-github is unclaimed and on no org's record yet, so neither lists it.
    expect(await ids(admin1)).toEqual(['conn-org-1']);
    expect(await ids(admin2)).toEqual(['conn-org-2']);
    expect((await reconnect(admin2, 'conn-org-1')).status).toBe(404);
    expect((await reconnect(admin1, 'conn-github')).status).toBe(404);
    expect((await reconnect(admin1, 'conn-org-1')).status).toBe(201);

    const member = connectRoutes({ workosId: 'member-1', organizationId: 'org-1' }, []);
    const refused = await member.request('/web/integrations/platform/github/connect-session', { method: 'POST' });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ error: 'organization_admin_required' });
    expect((await reconnect(member, 'conn-org-1')).status).toBe(403);
    expect(platform.requests.filter(request => request.path.includes('session'))).toHaveLength(1);

    // Switching on acme, which org-1 holds on the legacy app, makes conn-github org-1's without claiming it.
    expect((await switchApps()).status).toBe(200);
    expect(await ids(admin1)).toEqual(['conn-github', 'conn-org-1']);
    expect(await ids(admin2)).toEqual(['conn-org-2']);
  });

  it('lets exactly one of two concurrent switches move the installations', async () => {
    const { switchApps, sourceControl } = await setup();
    const responses = await Promise.all([switchApps(), switchApps()]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const bodies = await Promise.all(responses.map(response => response.json()));
    expect(bodies.map(body => body.switched).sort()).toEqual([false, true]);
    expect(await sourceControl.installations.list({ orgId: 'org-1' })).toMatchObject([{ externalId: '900' }]);
  });

  it('merges two legacy installations of one account onto the new one', async () => {
    const { switchApps, sourceControl, legacy, linkRepository, modes, generic } = await setup();
    // A minute newer, so the older installation is the one kept: rows made in one millisecond have no order.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    const second = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'admin-1',
      externalId: '8',
      accountName: 'acme',
    });
    vi.useRealTimers();
    const other = await linkRepository(second.id, '102', 'acme/api', 'proj-2');
    const subscriptions = generic as unknown as GithubSubscriptionStorage;
    await subscribeToPullRequest(
      {
        orgId: 'org-1',
        installationExternalId: '8',
        projectRepositoryId: other.link.id,
        repositoryExternalId: '102',
        repositorySlug: 'acme/api',
        changeRequestId: '3',
        sessionId: 'session-3',
        ownerId: 'admin-1',
        resourceId: 'resource-1',
        threadId: 'thread-3',
        source: 'factory-pr-create',
      },
      subscriptions,
    );

    expect((await switchApps()).status).toBe(200);
    expect(
      await listPullRequestSubscriptionsForWebhook(
        { installationExternalId: '900', repositoryExternalId: '102', changeRequestId: '3' },
        undefined,
        subscriptions,
      ),
    ).toMatchObject([{ sessionId: 'session-3' }]);
    expect(await sourceControl.installations.list({ orgId: 'org-1' })).toMatchObject([
      { id: legacy.id, externalId: '900' },
    ]);
    expect(await sourceControl.repositories.get({ orgId: 'org-1', id: other.repository.id })).toMatchObject({
      installationId: legacy.id,
    });
    expect(await sourceControl.connections.get({ orgId: 'org-1', id: other.connection.id })).toMatchObject({
      installationId: legacy.id,
    });
    expect((await modes.get('org-1')).installations?.[0]?.legacyInstallationIds).toEqual([7, 8]);
  });

  it('refuses a merge that would put one project on an installation twice, changing nothing', async () => {
    const { switchApps, sourceControl, legacy, linkRepository, projects, modes } = await setup();
    const second = await sourceControl.installations.upsert({
      orgId: 'org-1',
      connectedByUserId: 'admin-1',
      externalId: '8',
      accountName: 'acme',
    });
    await linkRepository(second.id, '102', 'acme/api', 'proj-1');

    const response = await switchApps();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'installation_conflict',
      conflicts: [{ kind: 'project_connection', externalId: '900', factoryProjectId: projects['proj-1'] }],
    });
    expect((await modes.get('org-1')).mode).toBe('legacy');
    expect(await sourceControl.installations.get({ orgId: 'org-1', id: legacy.id })).toMatchObject({ externalId: '7' });
    expect(await sourceControl.installations.get({ orgId: 'org-1', id: second.id })).toMatchObject({ externalId: '8' });
  });

  it('refuses when a repository the apps can’t reach is linked after the precheck', async () => {
    const { switchApps, seed, legacy, linkRepository, sourceControl, modes } = await setup();
    const withTransaction = seed.storage.withTransaction.bind(seed.storage);
    vi.spyOn(seed.storage, 'withTransaction').mockImplementationOnce(async fn => {
      await linkRepository(legacy.id, '555', 'acme/secret');
      return withTransaction(fn);
    });

    const response = await switchApps();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'switch_preconditions_failed',
      plan: { missing: { repositories: [{ slug: 'acme/secret', githubRepositoryId: '555' }] } },
    });
    expect((await modes.get('org-1')).mode).toBe('legacy');
    expect(await sourceControl.installations.get({ orgId: 'org-1', id: legacy.id })).toMatchObject({ externalId: '7' });
  });

  it('rolls the move back when the switch fails before committing', async () => {
    const { switchApps, sourceControl, legacy, modes, emitAudit } = await setup();
    vi.spyOn(PlatformGithubModes.prototype, 'saveConnect').mockRejectedValueOnce(new Error('disk full'));

    const response = await switchApps();
    expect(response.status).toBe(502);
    expect((await modes.get('org-1')).mode).toBe('legacy');
    expect(await sourceControl.installations.get({ orgId: 'org-1', id: legacy.id })).toMatchObject({ externalId: '7' });
    expect(emitAudit).not.toHaveBeenCalled();
  });
});
