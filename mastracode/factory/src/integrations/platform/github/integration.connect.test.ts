import { Mastra } from '@mastra/core/mastra';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { createBoardRegistry } from '../../../boards/index.js';
import type { IntegrationContext } from '../../base.js';
import { problem, startFakePlatform } from '../foundation/test-utils.js';
import type { FakePlatform } from '../foundation/test-utils.js';
import { createPlatformStorageForTests, mountApiRoutes } from '../test-utils.js';
import { FACTORY_GITHUB_PROVIDER_KEY } from './connect-events.js';
import {
  PlatformGithubConnectionInactiveError,
  PlatformGithubInstallationNotFoundError,
  PlatformGithubIntegration,
} from './integration.js';
import { PlatformGithubModes } from './mode.js';
import type { PlatformGithubModeStorage } from './mode.js';
import { startFakeGithub } from './test-utils.js';
import type { FakeGithub } from './test-utils.js';
import { setGithubUserPat } from './user-pat.js';

const FUTURE = '2099-01-01T00:00:00.000Z';

const rawPullRequest = (number: number, login: string) => ({
  number,
  title: 'Fix',
  body: 'Body',
  state: 'open',
  html_url: `https://github.com/acme/app/pull/${number}`,
  merged: false,
  mergeable: null,
  draft: false,
  head: { ref: 'fix', sha: 'h1' },
  base: { ref: 'main', repo: { id: 101, full_name: 'acme/app' } },
  user: { login, avatar_url: '', html_url: '' },
  assignees: [],
  requested_reviewers: [],
  created_at: '2026-11-13T10:00:00Z',
  updated_at: '2026-11-13T10:00:00Z',
});

function connection(
  platform: FakePlatform,
  id: string,
  integrationId: string,
  extra: { resourceId?: string; status?: string; accountLabel?: string } = {},
) {
  platform.orgConnections.push({ id, integrationId, status: 'active', ...extra });
  platform.linked.add(id);
}

async function setup(
  options: {
    /** False marks the org's app connection as needing reauthorization. */
    appActive?: boolean;
    users?: Record<string, string>;
    /** Valid PATs and the GitHub login each belongs to. */
    pats?: Record<string, string>;
    /** Makes the org's recorded `github` connection an end-user one. */
    orgGithubResourceId?: string;
    /** The events' project; null leaves it to the integration. */
    eventsProjectId?: string | null;
  } = {},
) {
  const platform = await startFakePlatform();
  const github: FakeGithub = await startFakeGithub();
  connection(platform, 'conn-github', FACTORY_GITHUB_PROVIDER_KEY, {
    ...(options.orgGithubResourceId ? { resourceId: options.orgGithubResourceId } : {}),
    ...(options.appActive === false ? { status: 'needs_reauth' } : {}),
  });
  platform.credentials.set('conn-github', { type: 'oauth2', accessToken: 'tok-github', expiresAt: FUTURE });
  // The app's connection names its installation; tokens are minted for that one.
  platform.contexts.set('conn-github', { connection_config: { installation_id: '900' }, metadata: null });
  const logins = new Map<string, string>();
  for (const [userId, login] of Object.entries(options.users ?? {})) {
    const id = `conn-user-${userId}`;
    connection(platform, id, FACTORY_GITHUB_PROVIDER_KEY, { resourceId: userId });
    platform.credentials.set(id, { type: 'oauth2', accessToken: `tok-${userId}`, expiresAt: FUTURE });
    logins.set(`tok-${userId}`, login);
  }
  for (const [token, login] of Object.entries(options.pats ?? {})) logins.set(token, login);

  const seed = await createPlatformStorageForTests();
  const integration = new PlatformGithubIntegration({
    connect: platform.connect(),
    githubApiUrl: github.baseUrl,
    events: {
      accessToken: 'platform-secret',
      ...(options.eventsProjectId === null ? {} : { projectId: options.eventsProjectId ?? platform.projectId }),
      eventsUrl: platform.baseUrl,
      reconnectDelayMs: 5,
      retry: { delayMs: 1 },
    },
  });
  const generic = seed.integrations.forIntegration('github');
  integration.initialize?.({ storage: generic });
  integration.versionControl.initialize({ storage: seed.sourceControl.forIntegration('github') });
  await new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage).saveConnect('org-1', {
    switchedAt: Date.parse('2026-11-13T00:00:00.000Z'),
    switchedBy: 'admin-1',
    installations: [{ accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' }],
  });

  const pulls: unknown[] = [];
  github.route = request => {
    if (request.path === '/user') {
      return request.token && logins.has(request.token)
        ? { status: 200, body: { login: logins.get(request.token) } }
        : { status: 401, body: { message: 'Bad credentials' } };
    }
    if (request.method === 'GET' && request.path === '/repos/acme/app/pulls') return { status: 200, body: pulls };
    if (request.method === 'POST' && request.path === '/repos/acme/app/pulls') {
      const author = request.token === 'tok-github' ? 'mastra-factory[bot]' : logins.get(request.token ?? '');
      return {
        status: 201,
        body: { ...rawPullRequest(7, author ?? 'ghost'), body: (request.body as { body?: string }).body },
      };
    }
    if (request.method === 'POST' && request.path === '/repos/acme/app/issues/7/assignees') {
      return {
        status: 201,
        body: { assignees: (request.body as { assignees: string[] }).assignees.map(login => ({ login })) },
      };
    }
    return undefined;
  };
  /** Calls the integration's routes as a signed-in user of org-1. */
  const asUser = (userId: string) => {
    const context = {
      auth: {
        enabled: () => true,
        ensureUser: vi.fn(async () => ({ workosId: userId, organizationId: 'org-1' })),
        tenant: () => ({ orgId: 'org-1', userId }),
        isOrganizationAdmin: vi.fn(async () => false),
      },
      sandbox: { enabled: true, provider: 'stub' },
      storage: { generic, sourceControl: seed.sourceControl.forIntegration('github'), projects: seed.projects },
      controller: {},
      stateSigner: {},
      baseUrl: 'https://factory.example',
    } as unknown as IntegrationContext;
    const app = new Hono();
    mountApiRoutes(app as never, integration.routes(context));
    return app;
  };
  return {
    platform,
    github,
    integration,
    asUser,
    generic,
    seed,
    storage: seed.sourceControl.forIntegration('github'),
  };
}

const openPullRequest = (integration: PlatformGithubIntegration, actingUserId: string) =>
  integration.versionControl.createPullRequest({
    connection: switchedConnection,
    sourceId: 'acme/app',
    headBranch: 'fix',
    baseBranch: 'main',
    title: 'Fix',
    body: 'Body',
    actingUserId,
  });

const switchedConnection = { type: 'app-installation' as const, installationId: 900, orgId: 'org-1' };

describe('PlatformGithubIntegration in connect mode', () => {
  it("calls GitHub with the app's token, never the legacy routes", async () => {
    const { platform, github, integration } = await setup();
    await integration.versionControl.listPullRequests({ connection: switchedConnection, sourceId: 'acme/app' });

    expect(github.calls('/repos/acme/app/pulls', 'GET').map(request => request.token)).toEqual(['tok-github']);
    expect(platform.requests.filter(request => request.path.startsWith('/v1/server'))).toEqual([]);
  });

  it('finds the installation by its id, or by the repository owner for a placeholder connection', async () => {
    const { github, integration } = await setup();
    // No org on the connection: the installation index names it.
    await integration.versionControl.listPullRequests({
      connection: { type: 'app-installation', installationId: 900 },
      sourceId: 'acme/app',
    });
    // Intake's placeholder installation id never matches; the owner does.
    await integration.versionControl.listPullRequests({
      connection: { type: 'app-installation', installationId: 1, orgId: 'org-1' },
      sourceId: 'acme/app',
    });
    expect(github.calls('/repos/acme/app/pulls', 'GET')).toHaveLength(2);
  });

  it('refuses a repository none of the switched installations serves', async () => {
    const { github, integration } = await setup();
    await expect(
      integration.versionControl.listPullRequests({
        connection: { type: 'app-installation', installationId: 1, orgId: 'org-1' },
        sourceId: 'other/app',
      }),
    ).rejects.toBeInstanceOf(PlatformGithubInstallationNotFoundError);
    expect(github.requests).toEqual([]);
  });

  it('refuses when the app connection is no longer active, never falling back to legacy', async () => {
    const { platform, github, integration } = await setup({ appActive: false });
    await expect(
      integration.versionControl.listPullRequests({ connection: switchedConnection, sourceId: 'acme/app' }),
    ).rejects.toBeInstanceOf(PlatformGithubConnectionInactiveError);
    expect(github.requests).toEqual([]);
    expect(platform.requests.filter(request => request.path.startsWith('/v1/server'))).toEqual([]);
  });

  it("lists the active installation's repositories for intake while another needs reauthorization", async () => {
    const { github, integration, generic } = await setup();
    await new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage).saveConnect('org-1', {
      switchedAt: Date.parse('2026-11-13T00:00:00.000Z'),
      installations: [
        { accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' },
        { accountLogin: 'globex', installationId: 910, connectionId: 'conn-gone' },
      ],
    });
    const route = github.route;
    github.route = request =>
      request.method === 'GET' && request.path === '/installation/repositories'
        ? {
            status: 200,
            body: {
              repositories: [
                {
                  id: 101,
                  name: 'app',
                  full_name: 'acme/app',
                  private: false,
                  default_branch: 'main',
                  html_url: 'https://github.com/acme/app',
                  owner: { login: 'acme' },
                },
              ],
            },
          }
        : route?.(request);

    const sources = await integration.intake.listSources({ orgId: 'org-1', userId: 'user-1' });

    expect(sources.map(source => source.id)).toEqual(['acme/app']);
    // The reauthorization still shows where it is fixed, and operations on that installation are refused.
    await expect(
      integration.versionControl.listPullRequests({
        connection: { type: 'app-installation', installationId: 910, orgId: 'org-1' },
        sourceId: 'globex/site',
      }),
    ).rejects.toBeInstanceOf(PlatformGithubConnectionInactiveError);
  });

  it("reconciles a pull request from GitHub's own fields, keeping its assignees, reviewers, labels and merger", async () => {
    const { github, integration } = await setup();
    const route = github.route;
    github.route = request =>
      request.method === 'GET' && request.path === '/repos/acme/app/pulls/34'
        ? {
            status: 200,
            body: {
              number: 34,
              title: 'Ship intake',
              state: 'closed',
              html_url: 'https://github.example.com/acme/app/pull/34',
              merged: true,
              draft: false,
              head: { ref: 'feat/intake', sha: 'abc' },
              base: { ref: 'main', repo: { id: 101, full_name: 'acme/app' } },
              user: { login: 'ada' },
              assignees: [{ login: 'linus' }],
              requested_reviewers: [{ login: 'margaret' }],
              labels: [{ name: 'bug' }, 'urgent'],
              merged_by: { login: 'grace' },
              created_at: '2026-07-01T00:00:00Z',
              updated_at: '2026-07-02T00:00:00Z',
            },
          }
        : route?.(request);

    await expect(
      integration.fetchPullRequestState({ installationId: 900, repository: 'acme/app', number: 34 }),
    ).resolves.toStrictEqual({
      title: 'Ship intake',
      url: 'https://github.example.com/acme/app/pull/34',
      state: 'closed',
      draft: false,
      merged: true,
      assignees: ['linus'],
      requestedReviewers: ['margaret'],
      labels: ['bug', 'urgent'],
      headBranch: 'feat/intake',
      headSha: 'abc',
      updatedAt: '2026-07-02T00:00:00Z',
      baseBranch: 'main',
      author: 'ada',
      createdAt: '2026-07-01T00:00:00Z',
      mergedBy: 'grace',
    });
  });

  it("reconciles an issue's close reason, and refuses a number that is a pull request's", async () => {
    const { github, integration } = await setup();
    const issue = (number: number, extra: Record<string, unknown> = {}) => ({
      number,
      title: `Issue ${number}`,
      state: 'closed',
      state_reason: 'not_planned',
      html_url: `https://github.example.com/acme/app/issues/${number}`,
      labels: [{ name: 'wontfix' }],
      assignees: [{ login: 'linus' }],
      user: { login: 'ada' },
      created_at: '2026-07-01T00:00:00Z',
      updated_at: '2026-07-02T00:00:00Z',
      ...extra,
    });
    const route = github.route;
    github.route = request =>
      request.method === 'GET' && request.path === '/repos/acme/app/issues/5'
        ? { status: 200, body: issue(5) }
        : request.method === 'GET' && request.path === '/repos/acme/app/issues/6'
          ? { status: 200, body: issue(6, { pull_request: { url: 'https://api.github.com/repos/acme/app/pulls/6' } }) }
          : route?.(request);

    await expect(
      integration.fetchIssueState({ installationId: 900, repository: 'acme/app', number: 5 }),
    ).resolves.toStrictEqual({
      title: 'Issue 5',
      url: 'https://github.example.com/acme/app/issues/5',
      state: 'closed',
      stateReason: 'not_planned',
      assignees: ['linus'],
      labels: ['wontfix'],
      author: 'ada',
      createdAt: '2026-07-01T00:00:00Z',
      updatedAt: '2026-07-02T00:00:00Z',
    });
    await expect(
      integration.fetchIssueState({ installationId: 900, repository: 'acme/app', number: 6 }),
    ).resolves.toBeNull();
  });

  it('keeps reading open issues past a page of only pull requests', async () => {
    const { github, integration } = await setup();
    const item = (number: number, pullRequest = false) => ({
      number,
      title: `Item ${number}`,
      state: 'open',
      html_url: `https://github.example.com/acme/app/${pullRequest ? 'pull' : 'issues'}/${number}`,
      labels: [],
      assignees: [],
      user: { login: 'ada' },
      created_at: '2026-07-01T00:00:00Z',
      updated_at: '2026-07-02T00:00:00Z',
      ...(pullRequest ? { pull_request: { url: `https://api.github.com/repos/acme/app/pulls/${number}` } } : {}),
    });
    // GitHub's first page is 30 pull requests; the issue is on the second.
    const pages: Record<string, unknown[]> = {
      '1': Array.from({ length: 30 }, (_, i) => item(100 + i, true)),
      '2': [item(7)],
    };
    const route = github.route;
    github.route = request =>
      request.method === 'GET' && request.path === '/repos/acme/app/issues'
        ? { status: 200, body: pages[request.query.get('page') ?? ''] ?? [] }
        : route?.(request);

    const states = await integration.listOpenIssueStates({ installationId: 900, repository: 'acme/app' });
    expect(states.map(state => state.number)).toEqual([7]);

    const connection = { type: 'app-installation' as const, installationId: 900, orgId: 'org-1' };
    const first = await integration.intake.listIssues({ connection, sourceIds: ['acme/app'] });
    expect(first).toEqual({ issues: [], nextCursor: '2' });
    const second = await integration.intake.listIssues({ connection, sourceIds: ['acme/app'], cursor: '2' });
    expect(second.issues.map(issue => issue.id)).toEqual(['7']);
    expect(second.nextCursor).toBeNull();
  });

  it("searches the repo picker's repositories through the Connect GitHub App, never the legacy routes", async () => {
    const { platform, github, integration } = await setup();
    const repository = (name: string, pushedAt: string) => ({
      id: name.length,
      name,
      full_name: `acme/${name}`,
      private: false,
      default_branch: 'main',
      html_url: `https://github.com/acme/${name}`,
      pushed_at: pushedAt,
      owner: { login: 'acme' },
    });
    const route = github.route;
    github.route = request =>
      request.method === 'GET' && request.path === '/installation/repositories'
        ? {
            status: 200,
            body: {
              repositories: [
                repository('app', '2026-11-01T00:00:00Z'),
                repository('docs', '2026-11-12T00:00:00Z'),
                repository('mobile-app', '2026-11-10T00:00:00Z'),
                repository('apps-infra', '2026-11-05T00:00:00Z'),
              ],
            },
          }
        : route?.(request);

    const found = await integration.listInstallationRepos(900, { query: 'APP', limit: 2 });

    expect(found.map(repo => repo.fullName)).toEqual(['acme/mobile-app', 'acme/apps-infra']);
    expect(found.every(repo => repo.installationId === 900)).toBe(true);
    expect((await integration.getInstallationRepo(900, 'acme/docs'))?.pushedAt).toBe('2026-11-12T00:00:00Z');
    expect(github.calls('/installation/repositories', 'GET').every(request => request.token === 'tok-github')).toBe(
      true,
    );
    expect(platform.requests.filter(request => request.path.startsWith('/v1/server'))).toEqual([]);
  });

  it("stops handing out the legacy app's cached sandbox grant once the org switches", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    const { platform, integration, generic } = await setup();
    platform.route = (method, path) =>
      method === 'POST' && path === '/v1/server/github-app/installations/900/token'
        ? { status: 200, body: { token: 'tok-legacy' } }
        : undefined;
    // org-2 is still on the legacy app.
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-2',
      userId: 'user-1',
      installation: { externalId: '900', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-2',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });
    const grant = () =>
      integration.versionControl.getRepositoryAccess({ orgId: 'org-2', repositoryId: repository!.id });
    expect((await grant())?.authorization).toEqual({ scheme: 'bearer', token: 'tok-legacy' });

    await new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage).saveConnect('org-2', {
      switchedAt: Date.now(),
      installations: [{ accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' }],
    });
    // Long enough for this replica to read the switch, well inside the grant's own lifetime.
    vi.setSystemTime(Date.now() + 60_000);

    expect((await grant())?.authorization).toEqual({ scheme: 'bearer', token: 'tok-github@app' });
  });

  it('hands an agent sandbox a token scoped to its repository, never an installation-wide one', async () => {
    const { platform, integration, storage } = await setup();
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '900', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });
    expect(await storage.repositories.get({ orgId: 'org-1', id: repository!.id })).not.toBeNull();

    const access = await integration.versionControl.getRepositoryAccess({
      orgId: 'org-1',
      repositoryId: repository!.id,
    });

    expect(access?.authorization).toEqual({ scheme: 'bearer', token: 'tok-github@app' });
    expect(platform.requests.filter(request => request.path.includes('token'))).toEqual([
      {
        method: 'POST',
        path: '/v2/connections/conn-github/github/app/installations/900/access_tokens',
        query: new URLSearchParams(),
        body: {
          repositories: ['app'],
          permissions: {
            actions: 'read',
            checks: 'read',
            contents: 'write',
            issues: 'write',
            pull_requests: 'write',
            statuses: 'read',
          },
        },
      },
    ]);
    expect(platform.requests.filter(request => request.path.endsWith('/credentials'))).toEqual([]);
  });

  it("won't mint a sandbox token through an app connection that is no longer active", async () => {
    const { platform, integration } = await setup({ appActive: false });
    const installation = await integration.versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: { externalId: '900', accountName: 'acme', accountType: 'Organization' },
    });
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });

    await expect(
      integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: repository!.id }),
    ).rejects.toBeInstanceOf(PlatformGithubConnectionInactiveError);
    expect(platform.requests.filter(request => request.path.includes('token'))).toEqual([]);
  });

  it("moves a repository to the account's reinstalled app when the old installation's connection is no longer active", async () => {
    const { platform, integration, generic, storage } = await setup({ appActive: false });
    connection(platform, 'conn-github-new', FACTORY_GITHUB_PROVIDER_KEY);
    platform.credentials.set('conn-github-new', { type: 'oauth2', accessToken: 'tok-github-new', expiresAt: FUTURE });
    platform.contexts.set('conn-github-new', { connection_config: { installation_id: '910' }, metadata: null });
    await new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage).saveConnect('org-1', {
      switchedAt: Date.parse('2026-11-13T00:00:00.000Z'),
      installations: [
        { accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' },
        { accountLogin: 'acme', installationId: 910, connectionId: 'conn-github-new' },
      ],
    });
    const register = (externalId: string) =>
      integration.versionControl.registerInstallation({
        orgId: 'org-1',
        userId: 'user-1',
        installation: { externalId, accountName: 'acme', accountType: 'Organization' },
      });
    const stale = await register('900');
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: stale.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });
    const replacement = await register('910');

    const access = await integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: repository!.id });

    expect(access.authorization.token).toBeTruthy();
    expect((await storage.repositories.get({ orgId: 'org-1', id: repository!.id }))?.installationId).toBe(replacement.id);
  });

  it("moves a repository to the account's reinstalled app when the org's record no longer lists its old installation", async () => {
    const { platform, integration, generic, storage } = await setup();
    connection(platform, 'conn-github-new', FACTORY_GITHUB_PROVIDER_KEY);
    platform.credentials.set('conn-github-new', { type: 'oauth2', accessToken: 'tok-github-new', expiresAt: FUTURE });
    platform.contexts.set('conn-github-new', { connection_config: { installation_id: '910' }, metadata: null });
    // A refresh replaced 900 with 910 in the record, but the repository still names 900.
    await new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage).saveConnect('org-1', {
      switchedAt: Date.parse('2026-11-13T00:00:00.000Z'),
      installations: [{ accountLogin: 'acme', installationId: 910, connectionId: 'conn-github-new' }],
    });
    const register = (externalId: string) =>
      integration.versionControl.registerInstallation({
        orgId: 'org-1',
        userId: 'user-1',
        installation: { externalId, accountName: 'acme', accountType: 'Organization' },
      });
    const stale = await register('900');
    const [repository] = await integration.versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: stale.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main' }],
    });
    const replacement = await register('910');

    const access = await integration.versionControl.getRepositoryAccess({ orgId: 'org-1', repositoryId: repository!.id });

    expect(access.authorization.token).toBe('tok-github-new@app');
    expect((await storage.repositories.get({ orgId: 'org-1', id: repository!.id }))?.installationId).toBe(replacement.id);
  });

  it('opens a pull request as the app, naming the acting user by their GitHub login, and has the app assign them', async () => {
    const { github, integration } = await setup({ users: { 'user-1': 'octocat' } });
    const created = await integration.versionControl.createPullRequest({
      connection: switchedConnection,
      sourceId: 'acme/app',
      headBranch: 'fix',
      baseBranch: 'main',
      title: 'Fix',
      body: 'Body',
      actingUserId: 'user-1',
    });

    // Legacy parity: the pull request stays Factory-authored, so Factory's rules still treat it as its own.
    const [request] = github.calls('/repos/acme/app/pulls', 'POST');
    expect(request?.token).toBe('tok-github');
    expect((request?.body as { body: string }).body).toBe('> Opened by @octocat\n\nBody');
    expect(github.calls('/repos/acme/app/issues/7/assignees', 'POST')).toEqual([
      expect.objectContaining({ token: 'tok-github', body: { assignees: ['octocat'] } }),
    ]);
    expect(created.assignees).toEqual(['octocat']);
  });

  it('opens a pull request as the app, naming the acting user, when they have not connected GitHub', async () => {
    const { github, integration } = await setup();
    await integration.versionControl.createPullRequest({
      connection: switchedConnection,
      sourceId: 'acme/app',
      headBranch: 'fix',
      baseBranch: 'main',
      title: 'Fix',
      body: 'Body',
      actingUserId: 'user-1',
    });

    const [request] = github.calls('/repos/acme/app/pulls', 'POST');
    expect(request?.token).toBe('tok-github');
    expect((request?.body as { body: string }).body).toMatch(/^> Opened by @user-1\n/);
    expect(github.calls('/repos/acme/app/issues/7/assignees', 'POST')).toEqual([]);
  });

  it("tells a switched org's session its people's logins from their own Mastra Factory app connections", async () => {
    const { platform, integration } = await setup({ users: { 'user-1': 'octocat' } });

    await expect(
      integration.versionControl.getPullRequestAssigneeLogins?.({ orgId: 'org-1', userIds: ['user-1', 'user-2'] }),
    ).resolves.toEqual(['octocat']);
    expect(platform.requests.some(request => request.path.startsWith('/v1/server/github'))).toBe(false);
  });

  it("assigns the other participants when one person's GitHub credential is rejected", async () => {
    const { platform, github, integration } = await setup({ users: { 'user-1': 'octocat' } });
    // user-2's connection hands out a token GitHub refuses.
    connection(platform, 'conn-user-user-2', FACTORY_GITHUB_PROVIDER_KEY, { resourceId: 'user-2' });
    platform.credentials.set('conn-user-user-2', { type: 'oauth2', accessToken: 'tok-revoked', expiresAt: FUTURE });

    const created = await integration.versionControl.createPullRequest({
      connection: switchedConnection,
      sourceId: 'acme/app',
      headBranch: 'fix',
      baseBranch: 'main',
      title: 'Fix',
      body: 'Body',
      actingUserId: 'user-2',
      additionalAssigneeUserIds: ['user-1'],
    });

    expect(github.calls('/repos/acme/app/issues/7/assignees', 'POST')).toEqual([
      expect.objectContaining({ token: 'tok-github', body: { assignees: ['octocat'] } }),
    ]);
    expect(created.assignees).toEqual(['octocat']);
  });

  it('keeps two orgs switched to the same installation apart, and never routes a legacy installation to the app', async () => {
    const { platform, github, integration, generic } = await setup({ pats: { 'pat-org2': 'hubot' } });
    const modes = new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage, { cacheTtlMs: 0 });
    // Every tenant sees the project's app connections, so a second org can switch to installation 900 too.
    await modes.saveConnect('org-2', {
      switchedAt: Date.parse('2026-11-14T00:00:00.000Z'),
      installations: [{ accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' }],
    });
    await setGithubUserPat(generic as never, 'org-2', 'user-1', 'pat-org2', 'hubot');
    await expect(modes.orgsForInstallation(900)).resolves.toEqual(['org-1', 'org-2']);

    // The same person is named per the org the call is made in: their org-2 PAT never leaks into org-1.
    for (const orgId of ['org-1', 'org-2']) {
      await integration.versionControl.createPullRequest({
        connection: { type: 'app-installation', installationId: 900, orgId },
        sourceId: 'acme/app',
        headBranch: 'fix',
        baseBranch: 'main',
        title: 'Fix',
        body: 'Body',
        actingUserId: 'user-1',
      });
    }
    expect(
      github
        .calls('/repos/acme/app/pulls', 'POST')
        .map(request => (request.body as { body: string }).body.split('\n')[0]),
    ).toEqual(['> Opened by @user-1', '> Opened by @hubot']);

    // A call that doesn't name its org still reaches the installation through the apps.
    await integration.versionControl.listPullRequests({
      connection: { type: 'app-installation', installationId: 900 },
      sourceId: 'acme/app',
    });
    expect(github.calls('/repos/acme/app/pulls', 'GET').map(request => request.token)).toEqual(['tok-github']);

    // A legacy app installation is never claimed, so it stays on the legacy routes.
    await integration.versionControl
      .listPullRequests({ connection: { type: 'app-installation', installationId: 7 }, sourceId: 'acme/app' })
      .catch(() => undefined);
    expect(github.calls('/repos/acme/app/pulls', 'GET')).toHaveLength(1);
    expect(platform.requests.some(request => request.path.startsWith('/v1/server/github'))).toBe(true);
  });

  it("never treats a user's end-user `github` connection as the org's", async () => {
    const { integration } = await setup({ orgGithubResourceId: 'user-1' });

    await expect(
      integration.versionControl.listPullRequests({ connection: switchedConnection, sourceId: 'acme/app' }),
    ).rejects.toBeInstanceOf(PlatformGithubConnectionInactiveError);
  });

  describe("a user's own GitHub PAT", () => {
    const save = (app: Hono, token: string) =>
      app.request('/web/github/user-pat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });

    it('checks it with GitHub, keeps it per user, and never sends it back', async () => {
      const { asUser } = await setup({ pats: { 'pat-good': 'hubot' } });
      const ada = asUser('user-1');

      const saved = await save(ada, 'pat-good');
      const text = await saved.text();
      expect(saved.status).toBe(200);
      expect(JSON.parse(text)).toEqual({ configured: true, login: 'hubot' });
      expect(text).not.toContain('pat-good');

      await expect((await ada.request('/web/github/user-pat')).json()).resolves.toEqual({
        configured: true,
        login: 'hubot',
      });
      await expect((await asUser('user-2').request('/web/github/user-pat')).json()).resolves.toEqual({
        configured: false,
        login: null,
      });
    });

    it.each([
      ['a null body', 'null', 'A token is required'],
      ['no token', '{}', 'A token is required'],
      ['a blank token', JSON.stringify({ token: '  ' }), 'A token is required'],
      ['a token with whitespace', JSON.stringify({ token: 'pat good' }), 'Token must not contain whitespace'],
    ])('answers 400 for %s', async (_, body, error) => {
      const { asUser } = await setup();
      const response = await asUser('user-1').request('/web/github/user-pat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error });
    });

    it('refuses a token GitHub rejects, and stores nothing', async () => {
      const { asUser } = await setup();
      const ada = asUser('user-1');

      const saved = await save(ada, 'pat-bad');
      expect(saved.status).toBe(400);
      await expect((await ada.request('/web/github/user-pat')).json()).resolves.toEqual({
        configured: false,
        login: null,
      });
    });

    it('names the user by the login of their saved token, and stops once it is removed', async () => {
      const { github, integration, asUser } = await setup({ pats: { 'pat-good': 'hubot' } });
      const ada = asUser('user-1');

      // Remembered "no token" must not outlive saving one.
      await openPullRequest(integration, 'user-1');
      expect((await save(ada, 'pat-good')).status).toBe(200);
      await openPullRequest(integration, 'user-1');
      expect((await ada.request('/web/github/user-pat', { method: 'DELETE' })).status).toBe(200);
      await openPullRequest(integration, 'user-1');

      const opened = github.calls('/repos/acme/app/pulls', 'POST');
      expect(opened.map(request => request.token)).toEqual(['tok-github', 'tok-github', 'tok-github']);
      expect(opened.map(request => (request.body as { body: string }).body.split('\n')[0])).toEqual([
        '> Opened by @user-1',
        '> Opened by @hubot',
        '> Opened by @user-1',
      ]);
      expect(github.calls('/repos/acme/app/issues/7/assignees', 'POST')).toEqual([
        expect.objectContaining({ token: 'tok-github', body: { assignees: ['hubot'] } }),
      ]);
    });
  });

  describe("a user's own GitHub connection", () => {
    it("shows each user their own end-user connection, never the org's or another user's", async () => {
      const { asUser } = await setup({ users: { 'user-1': 'ada' } });

      const ada = await (await asUser('user-1').request('/web/github/user-connection')).json();
      expect(ada).toEqual({
        connection: { id: 'conn-user-user-1', status: 'active', accountLabel: null },
        pat: { configured: false, login: null },
      });
      const grace = await (await asUser('user-2').request('/web/github/user-connection')).json();
      expect(grace).toEqual({ connection: null, pat: { configured: false, login: null } });
    });

    it("keeps reporting the user's token when their connection can't be looked up", async () => {
      const { platform, asUser } = await setup({ pats: { 'pat-good': 'hubot' } });
      const ada = asUser('user-1');
      await ada.request('/web/github/user-pat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'pat-good' }),
      });
      platform.nextListingReplies.push(problem(503, 'unavailable'));

      const response = await ada.request('/web/github/user-connection');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        connection: null,
        connectionError: expect.any(String),
        pat: { configured: true, login: 'hubot' },
      });
    });

    it("doesn't report the user connected while their connection can't be looked up, as writes can't run as them", async () => {
      const { platform, asUser } = await setup({ pats: { 'pat-good': 'hubot' } });
      const ada = asUser('user-1');
      await ada.request('/web/github/user-pat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'pat-good' }),
      });
      platform.nextListingReplies.push(problem(503, 'unavailable'));

      const status = await (await ada.request('/web/github/status')).json();
      expect(status).toMatchObject({ userConnected: false, userGithubUsername: null });
    });

    it('reports the identity writes run as: the active connection before the token', async () => {
      const { platform, asUser } = await setup({ users: { 'user-1': 'octocat' }, pats: { 'pat-good': 'hubot' } });
      platform.orgConnections.find(c => c.id === 'conn-user-user-1')!.accountLabel = 'octocat';
      const ada = asUser('user-1');
      await ada.request('/web/github/user-pat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'pat-good' }),
      });

      const status = await (await ada.request('/web/github/status')).json();
      expect(status).toMatchObject({ userConnected: true, userGithubUsername: 'octocat' });
    });

    it('starts a `github` connect session scoped to the signed-in user', async () => {
      const { platform, asUser } = await setup();

      const response = await asUser('user-1').request('/web/github/user-connection/connect-session', {
        method: 'POST',
      });
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toMatchObject({ integrationId: FACTORY_GITHUB_PROVIDER_KEY });
      expect(
        platform.requests.filter(request => request.method === 'POST' && request.path.endsWith('/connect-sessions')),
      ).toEqual([expect.objectContaining({ path: expect.stringContaining('/github/'), resourceId: 'user-1' })]);
    });
  });

  describe('Connect events', () => {
    /** Links acme/app (101) on installation 900 to a Factory project of org-1, and starts the integration's Connect event worker. */
    async function listening(options: Parameters<typeof setup>[0] = {}) {
      const env = await setup(options);
      const { seed, storage, integration, platform, generic } = env;
      const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'App' } });
      const installation = await storage.installations.upsert({
        orgId: 'org-1',
        connectedByUserId: 'user-1',
        externalId: '900',
      });
      const repository = await storage.repositories.upsert({
        orgId: 'org-1',
        input: { installationId: installation.id, externalId: '101', slug: 'acme/app', defaultBranch: 'main' },
      });
      const repositoryConnection = await storage.connections.create({
        orgId: 'org-1',
        factoryProjectId: project.id,
        installationId: installation.id,
        createdByUserId: 'user-1',
      });
      await storage.projectRepositories.link({
        orgId: 'org-1',
        connectionId: repositoryConnection.id,
        repositoryId: repository.id,
      });
      const context = {
        controller: {},
        storage: { generic, sourceControl: storage },
        runtime: { configVersion: 'test-rules', workItems: seed.workItems, boards: createBoardRegistry() },
      } as unknown as IntegrationContext;
      const worker = integration.workers(context).find(candidate => candidate.name === 'connect-events')!;
      worker.__registerMastra(new Mastra({ logger: false }));
      await worker.start();
      onTestFinished(() => worker.stop());
      await vi.waitFor(() => expect(platform.openStreams).toBe(1));
      // Pull request events are delivered by listing the pull request's subscriptions.
      const listByTarget = vi.spyOn(integration.integrationStorage!.subscriptions, 'listByTarget');
      return { ...env, listByTarget };
    }

    it("reads the events of the Connect project it switches orgs on, whatever the environment's project", async () => {
      vi.stubEnv('MASTRA_PROJECT_ID', 'another-project');
      onTestFinished(() => vi.unstubAllEnvs());
      // listening() waits for the worker's stream, which the fake serves only for its own project.
      await listening({ eventsProjectId: null });
    });

    it('refuses events from a project other than its Connect project', async () => {
      await expect(setup({ eventsProjectId: 'another-project' })).rejects.toThrow(
        /events\.projectId \(another-project\) must be the Connect project/,
      );
    });

    const pullRequestEdited = (sourceEventId: string, extra: { resourceId?: string; integrationId?: string } = {}) => ({
      connectionId: 'conn-github',
      integrationId: FACTORY_GITHUB_PROVIDER_KEY,
      eventType: 'pull_request.edited',
      sourceEventId,
      payload: {
        action: 'edited',
        number: 7,
        pull_request: rawPullRequest(7, 'grace'),
        repository: { id: 101, full_name: 'acme/app' },
        installation: { id: 900 },
        sender: { login: 'grace' },
      },
      ...extra,
    });

    it('delivers `github` webhooks from the events service to the org that switched to the connection', async () => {
      const { platform, listByTarget } = await listening();

      platform.publishConnect(pullRequestEdited('delivery-1'));

      await vi.waitFor(() => expect(listByTarget).toHaveBeenCalledTimes(1));
    });

    it('ignores events from end-user connections and from other providers', async () => {
      const { platform, listByTarget } = await listening();

      platform.publishConnect(pullRequestEdited('delivery-user', { resourceId: 'user-1' }));
      platform.publishConnect(pullRequestEdited('delivery-linear', { integrationId: 'linear' }));
      platform.publishConnect(pullRequestEdited('delivery-app'));

      // Events of one connection are handled in order: the app's comes last.
      await vi.waitFor(() => expect(listByTarget).toHaveBeenCalledTimes(1));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(listByTarget).toHaveBeenCalledTimes(1);
    });

    it("hands a push only to the projects of the orgs the event is for, never another org's on the same installation", async () => {
      const { seed, storage, integration, platform, generic } = await setup();
      // org-2 links the same repository through installation 900, but switched after this push was sent.
      await new PlatformGithubModes(() => generic as unknown as PlatformGithubModeStorage).saveConnect('org-2', {
        switchedAt: Date.parse('2099-01-01T00:00:00.000Z'),
        installations: [{ accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' }],
      });
      const projectIds: Record<string, string> = {};
      for (const orgId of ['org-1', 'org-2']) {
        const project = await seed.projects.create({ orgId, userId: 'user-1', input: { name: `App ${orgId}` } });
        projectIds[orgId] = project.id;
        const installation = await storage.installations.upsert({
          orgId,
          connectedByUserId: 'user-1',
          externalId: '900',
        });
        const repository = await storage.repositories.upsert({
          orgId,
          input: { installationId: installation.id, externalId: '101', slug: 'acme/app', defaultBranch: 'main' },
        });
        const connection = await storage.connections.create({
          orgId,
          factoryProjectId: project.id,
          installationId: installation.id,
          createdByUserId: 'user-1',
        });
        await storage.projectRepositories.link({ orgId, connectionId: connection.id, repositoryId: repository.id });
      }
      const onRepositoryPush = vi.fn();
      const context = {
        controller: {},
        storage: { generic, sourceControl: storage, projects: seed.projects },
        runtime: { configVersion: 'test-rules', workItems: seed.workItems, boards: createBoardRegistry() },
        hooks: { onRepositoryPush },
      } as unknown as IntegrationContext;
      const worker = integration.workers(context).find(candidate => candidate.name === 'connect-events')!;
      worker.__registerMastra(new Mastra({ logger: false }));
      await worker.start();
      onTestFinished(() => worker.stop());
      await vi.waitFor(() => expect(platform.openStreams).toBe(1));

      platform.publishConnect({
        connectionId: 'conn-github',
        integrationId: FACTORY_GITHUB_PROVIDER_KEY,
        eventType: 'push',
        sourceEventId: 'delivery-push',
        payload: {
          ref: 'refs/heads/main',
          after: 'b'.repeat(40),
          repository: { id: 101, full_name: 'acme/app', default_branch: 'main' },
          installation: { id: 900 },
          sender: { login: 'grace' },
        },
      });

      await vi.waitFor(() => expect(onRepositoryPush).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(onRepositoryPush.mock.calls.map(([event]) => [event.orgId, event.factoryProjectId])).toEqual([
        ['org-1', projectIds['org-1']],
      ]);
    });

    it('takes no events from the deployment’s per-connection event poller', async () => {
      const { integration } = await setup();
      expect(integration.connectEventRoute({} as IntegrationContext)).toBeNull();
    });
  });
});
