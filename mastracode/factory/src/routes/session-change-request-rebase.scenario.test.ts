import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RequestContext } from '@mastra/core/request-context';
import type { ProviderStatus } from '@mastra/core/workspace';
import { FactorySandbox, MastraSandbox } from '@mastra/core/workspace';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { GitLabApiClient } from '../integrations/gitlab/api.js';
import { buildGitLabVersionControl } from '../integrations/gitlab/version-control.js';
import { SessionRetirementCoordinator } from '../sandbox/session-retirement.js';
import { FactoryCheckoutHoldProcessor } from '../session/checkout-hold.js';
import type { SourceControlSession, SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import { createProjectSessionsReader } from './project-sessions.js';
import { buildSourceControlSessionRoutes } from './source-control-sessions.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

type RouteOptions = Parameters<typeof buildSourceControlSessionRoutes>[0];

const OWNER = { workosId: 'user-1', organizationId: 'org-1' };
const MEMBER = { workosId: 'member-1', organizationId: 'org-1' };
const BRANCH = 'factory/session-task';

// A Factory session opened merge request !17 from its branch, then `main` moved
// and GitLab asks for a rebase. Everything below the HTTP boundary is real: the
// routes, the GitLab client and its polling, storage, and Git. GitLab itself is
// a fake at the wire that rebases a real repository when asked to.
describe('scenario: rebasing a GitLab merge request from its Factory session', () => {
  let root: string;
  let origin: string;
  let host: string;
  let checkout: string;
  let pushedHead: string;
  let source: { source_branch: string; source_project_id: number | null };
  let targetBranch: string;
  let staleDiff: boolean;
  let afterPreflight: (() => void | Promise<void>) | undefined;
  let agentWorking: boolean;
  let gitlabRequests: string[];
  /** Runs when GitLab accepts a rebase, while its background job is still going. */
  let whileGitLabRebases: (() => void | Promise<void>) | undefined;
  /** When set, GitLab accepts a rebase but its background job only runs once `finishGitLabJob` is called. */
  let slowGitLabJob: boolean;
  let jobVisible: boolean;
  let finishGitLabJob: (() => void) | undefined;
  /** How many merge request reads GitLab fails after it accepted a rebase. */
  let failedReadsAfterRebase: number;
  let lostAcknowledgement: 'disconnect' | 'gateway' | undefined;
  let audited: Array<{ action: string; metadata?: Record<string, unknown> }>;
  let sourceControl: SourceControlStorageHandle;
  let session: SourceControlSession;
  let app: Hono;
  let restartFactory: () => Promise<void>;
  let polling: { intervalMs: number; timeoutMs: number; pendingTimeoutMs: number };
  /** A Factory server over the same storage and sandbox, deployed as described. */
  let factoryServer: (deployment?: Partial<RouteOptions>) => Hono;

  function gitEnvironment() {
    return {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: root,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    };
  }

  function tryGit(dir: string, ...args: string[]) {
    return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnvironment() });
  }

  function git(dir: string, ...args: string[]) {
    const result = tryGit(dir, ...args);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  function identify(dir: string) {
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
  }

  const remoteHead = () => git(origin, 'rev-parse', `refs/heads/${BRANCH}`);

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  /** GitLab at the wire: reads describe the real branch, and a rebase replays it onto main in a real repository. */
  function fakeGitLab() {
    let mergeError: string | null = null;
    let accepted = false;
    return async (url: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
      const { pathname, searchParams } = new URL(String(url));
      gitlabRequests.push(`${init?.method} ${pathname}`);
      if (pathname.endsWith('/repository/merge_base')) {
        const refs = searchParams.getAll('refs[]');
        return json({ id: git(origin, 'merge-base', ...refs) });
      }
      if (pathname.endsWith('/repository/branches')) {
        const pattern = new RegExp(searchParams.get('regex')!);
        const branches = [BRANCH, targetBranch].filter(name => pattern.test(name));
        return json(branches.map(name => ({ name, commit: { id: git(origin, 'rev-parse', `refs/heads/${name}`) } })));
      }
      if (!pathname.includes('/merge_requests/17')) return json({ message: '404 Not Found' }, 404);
      if (init?.method === 'PUT' && pathname.endsWith('/rebase')) {
        const job = () => {
          git(host, 'fetch', 'origin');
          git(host, 'checkout', '-B', BRANCH, `origin/${BRANCH}`);
          if (tryGit(host, 'rebase', `origin/${targetBranch}`).status === 0) {
            git(host, 'push', '--force', 'origin', BRANCH);
            mergeError = null;
          } else {
            git(host, 'rebase', '--abort');
            mergeError = 'Rebase failed: Rebase locally, resolve all conflicts, then push the branch.';
          }
          finishGitLabJob = undefined;
        };
        if (slowGitLabJob) finishGitLabJob = job;
        else job();
        accepted = true;
        await whileGitLabRebases?.();
        if (lostAcknowledgement === 'disconnect') throw new TypeError('Connection reset');
        if (lostAcknowledgement === 'gateway') return json({ message: 'Bad Gateway' }, 502);
        return json({ rebase_in_progress: true }, 202);
      }
      if (accepted && failedReadsAfterRebase > 0) {
        failedReadsAfterRebase -= 1;
        return json({ message: '502 Bad Gateway' }, 502);
      }
      const behind =
        tryGit(origin, 'merge-base', '--is-ancestor', 'refs/heads/main', `refs/heads/${BRANCH}`).status !== 0;
      return json({
        id: 1001,
        iid: 17,
        project_id: 101,
        title: 'Add feature',
        state: 'opened',
        web_url: 'https://gitlab.example.com/acme/app/-/merge_requests/17',
        ...source,
        target_branch: targetBranch,
        sha: staleDiff ? pushedHead : remoteHead(),
        merge_status: 'can_be_merged',
        detailed_merge_status: behind ? 'need_rebase' : 'mergeable',
        diverged_commits_count: Number(git(origin, 'rev-list', '--count', `refs/heads/${BRANCH}..refs/heads/main`)),
        rebase_in_progress: jobVisible && finishGitLabJob !== undefined,
        merge_error: mergeError,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      });
    };
  }

  const request = (pathSuffix: string, init: RequestInit = {}, viewer = OWNER) =>
    app.request(`/web/user-sessions/${session.sessionId}/change-request${pathSuffix}`, {
      ...init,
      headers: { 'x-test-user': viewer.workosId },
    });
  const rebase = (viewer = OWNER) => request('/rebase', { method: 'POST' }, viewer);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'factory-mr-rebase-'));
    origin = path.join(root, 'origin.git');
    host = path.join(root, 'host');
    // A repository `acme/app` checks out into `<sandbox home>/app`.
    checkout = path.join(root, 'app');
    source = { source_branch: BRANCH, source_project_id: 101 };
    targetBranch = 'main';
    staleDiff = false;
    afterPreflight = undefined;
    agentWorking = false;
    gitlabRequests = [];
    whileGitLabRebases = undefined;
    slowGitLabJob = false;
    jobVisible = true;
    finishGitLabJob = undefined;
    failedReadsAfterRebase = 0;
    lostAcknowledgement = undefined;
    audited = [];

    git(root, 'init', '--bare', '--initial-branch=main', origin);
    git(root, 'clone', origin, host);
    identify(host);
    await writeFile(path.join(host, 'base.txt'), 'A\n');
    git(host, 'add', '.');
    git(host, 'commit', '-m', 'A');
    git(host, 'push', 'origin', 'main');

    git(root, 'clone', '--no-local', origin, checkout);
    identify(checkout);
    git(checkout, 'checkout', '-b', BRANCH);
    await writeFile(path.join(checkout, 'feature.txt'), 'feature\n');
    git(checkout, 'add', '.');
    git(checkout, 'commit', '-m', 'Add feature');
    git(checkout, 'push', 'origin', BRANCH);
    pushedHead = git(checkout, 'rev-parse', 'HEAD');

    await writeFile(path.join(host, 'base.txt'), 'B\n');
    git(host, 'commit', '-am', 'B');
    git(host, 'push', 'origin', 'main');

    const database = await createSharedFactoryDatabaseForTests();
    let seed = await database.connect('initial');
    polling = { intervalMs: 1, timeoutMs: 200, pendingTimeoutMs: 20_000 };
    const fetchImpl = fakeGitLab();
    sourceControl = seed.sourceControl.forIntegration('gitlab');
    const connection = { type: 'oauth' as const, accessToken: 'gitlab-connection:connection-1' };
    function createVersionControl() {
      const api = new GitLabApiClient({
        baseUrl: 'https://gitlab.example.com',
        accessToken: 'glpat-secret',
        fetchImpl,
      });
      const versionControl = buildGitLabVersionControl({
        contextForConnection: async () => ({
          api,
          connection,
          host: 'gitlab.example.com',
          repositoryAccessToken: async () => 'glpat-secret',
        }),
        rebasePolling: polling,
      });
      versionControl.initialize({ storage: sourceControl });
      return versionControl;
    }
    let versionControl = createVersionControl();
    restartFactory = async () => {
      seed = await database.connect('restarted');
      sourceControl = seed.sourceControl.forIntegration('gitlab');
      versionControl = createVersionControl();
      app = factoryServer();
    };
    const installation = await versionControl.registerInstallation({
      orgId: 'org-1',
      userId: 'user-1',
      installation: {
        externalId: 'connection-1',
        accountName: 'acme',
        accountType: 'group',
        metadata: { connection, scope: 'group' },
      },
    });
    const [repository] = await versionControl.registerRepositories({
      orgId: 'org-1',
      installationId: installation.id,
      repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main', metadata: { archived: false } }],
    });
    const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'App' } });
    const linkConnection = await sourceControl.connections.create({
      orgId: 'org-1',
      factoryProjectId: project.id,
      installationId: installation.id,
      createdByUserId: 'user-1',
    });
    const projectRepository = await sourceControl.projectRepositories.link({
      orgId: 'org-1',
      connectionId: linkConnection.id,
      repositoryId: repository!.id,
    });
    session = await sourceControl.sessions.create({
      sessionId: 'session-rebase',
      factoryProjectId: project.id,
      projectRepositoryId: projectRepository.id,
      orgId: 'org-1',
      userId: OWNER.workosId,
      branch: BRANCH,
      baseBranch: 'main',
      visibility: 'org',
    });
    // What opening the merge request from the session records.
    await sourceControl.sessionRepositories.upsert({
      sessionId: session.sessionId,
      projectRepositoryId: projectRepository.id,
      branch: BRANCH,
      changeRequestId: '17',
      changeRequestUrl: 'https://gitlab.example.com/acme/app/-/merge_requests/17',
    });

    const sandbox = {
      id: 'real-git',
      provider: 'test',
      async executeCommand(command: string, args: string[] = [], options?: { env?: Record<string, string> }) {
        const result = spawnSync(command, args, {
          encoding: 'utf8',
          cwd: root,
          env: { ...gitEnvironment(), ...options?.env },
          timeout: 10_000,
        });
        if (result.error) throw result.error;
        if (command === 'git' && args.includes('fetch') && afterPreflight) {
          await afterPreflight();
          afterPreflight = undefined;
        }
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const live = { stream: { isActive: () => agentWorking }, getWorkspace: () => ({ sandbox }) };
    const controller = {
      getSession: async () => live,
      queryThreadById: async () => null,
    } as unknown as NonNullable<RouteOptions['controller']>;

    factoryServer = (deployment = {}) => {
      const app = new Hono();
      app.use('*', async (context, next) => {
        const viewer = context.req.header('x-test-user') === MEMBER.workosId ? MEMBER : OWNER;
        context.set('factoryAuthUser' as never, viewer as never);
        await next();
      });
      mountApiRoutes(
        app as never,
        buildSourceControlSessionRoutes({
          auth: fakeRouteAuth({ isOrganizationAdmin: async () => false }),
          sourceControls: [sourceControl],
          versionControls: new Map([['gitlab', versionControl]]),
          projects: seed.projects,
          projectSessions: createProjectSessionsReader({ sourceControls: [sourceControl] }),
          memorySettings: seed.memorySettings,
          controller,
          ...deployment,
          audit: {
            record: async (event: { action: string; metadata?: Record<string, unknown> }) => {
              audited.push(event);
              return null;
            },
          } as unknown as NonNullable<RouteOptions['audit']>,
        }),
      );
      return app;
    };
    app = factoryServer();
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('shows the owner that the merge request needs a rebase and that they may start one', async () => {
    const response = await request('');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      changeRequest: {
        provider: 'gitlab',
        id: '17',
        url: 'https://gitlab.example.com/acme/app/-/merge_requests/17',
        state: 'open',
        merged: false,
        headSha: pushedHead,
        baseBranch: 'main',
        needsRebase: true,
      },
      canRebase: true,
    });
  });

  it('rebases on GitLab and leaves the session able to push its next commit', async () => {
    const response = await request('/rebase', {
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: pushedHead, expectedChangeRequestId: '17', expectedBaseBranch: 'main' }),
    });

    expect(response.status).toBe(200);
    const rebasedHead = remoteHead();
    expect(rebasedHead).not.toBe(pushedHead);
    await expect(response.json()).resolves.toEqual({ rebased: true, headSha: rebasedHead, checkoutSynced: true });

    // The session's checkout follows the rebase: main's change and its own commit.
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(rebasedHead);
    expect(await readFile(path.join(checkout, 'base.txt'), 'utf8')).toBe('B\n');
    expect(await readFile(path.join(checkout, 'feature.txt'), 'utf8')).toBe('feature\n');

    // What used to break: the agent's next push was rejected as non-fast-forward.
    await writeFile(path.join(checkout, 'feature.txt'), 'feature v2\n');
    git(checkout, 'commit', '-am', 'Follow up');
    git(checkout, 'push', 'origin', BRANCH);
    expect(remoteHead()).toBe(git(checkout, 'rev-parse', 'HEAD'));

    await expect((await request('')).json()).resolves.toMatchObject({ changeRequest: { needsRebase: false } });
    expect(audited).toEqual([
      expect.objectContaining({
        action: 'factory.session.change_request_rebased',
        metadata: expect.objectContaining({ previousHeadSha: pushedHead, headSha: rebasedHead, branch: BRANCH }),
      }),
    ]);
  });

  it.each([
    { source_branch: 'other-branch', source_project_id: 101 },
    { source_branch: BRANCH, source_project_id: 202 },
    { source_branch: BRANCH, source_project_id: null },
  ])('refuses a different or unknown source at the same commit: %o', async other => {
    source = other;

    const response = await rebase();

    expect(response.status).toBe(409);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    await expect((await request('')).json()).resolves.toMatchObject({ canRebase: false });
    expect(remoteHead()).toBe(pushedHead);
  });

  it('refuses an abbreviated confirmation instead of falling back to the latest commit', async () => {
    const response = await request('/rebase', {
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: pushedHead.slice(0, 8) }),
    });

    expect(response.status).toBe(400);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    expect(remoteHead()).toBe(pushedHead);
  });

  it('rejects a push between opening the confirmation and submitting it', async () => {
    await expect((await request('')).json()).resolves.toMatchObject({ changeRequest: { headSha: pushedHead } });
    git(host, 'fetch', 'origin');
    git(host, 'checkout', '-B', BRANCH, `origin/${BRANCH}`);
    git(host, 'commit', '--allow-empty', '-m', 'Push while the confirmation is open');
    git(host, 'push', 'origin', BRANCH);

    const response = await request('/rebase', {
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: pushedHead }),
    });

    expect(response.status).toBe(409);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    expect(audited).toEqual([]);
  });

  it.each(['before submission', 'after preflight'] as const)(
    'refuses a merge request retargeted %s even when the source commit is unchanged',
    async timing => {
      git(host, 'push', 'origin', 'main:refs/heads/release');
      const retarget = () => {
        targetBranch = 'release';
      };
      if (timing === 'before submission') retarget();
      else afterPreflight = retarget;

      const response = await request('/rebase', {
        method: 'POST',
        body: JSON.stringify({
          expectedHeadSha: pushedHead,
          expectedBaseBranch: 'main',
          expectedChangeRequestId: '17',
        }),
      });

      expect(response.status).toBe(409);
      expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
      expect(remoteHead()).toBe(pushedHead);
    },
  );

  it('refuses a confirmation for a different merge request at the same commit', async () => {
    const response = await request('/rebase', {
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: pushedHead, expectedChangeRequestId: '16', expectedBaseBranch: 'main' }),
    });
    expect(response.status).toBe(409);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
  });

  it('refuses a different source project at the same commit after preflight', async () => {
    afterPreflight = () => {
      source.source_project_id = 202;
    };

    expect((await rebase()).status).toBe(409);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
  });

  it('syncs the live branch even when GitLab still shows the previous diff after a rebase', async () => {
    staleDiff = true;

    const result = await rebase();

    expect(remoteHead()).not.toBe(pushedHead);
    expect(await result.json()).toEqual({ rebased: true, headSha: remoteHead(), checkoutSynced: true });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
    expect(audited[0]?.metadata?.headSha).toBe(remoteHead());
  });

  it.each([false, true])('refuses a new push after preflight (stale diff: %s)', async stale => {
    staleDiff = stale;
    afterPreflight = () => {
      git(host, 'fetch', 'origin');
      git(host, 'checkout', '-B', BRANCH, `origin/${BRANCH}`);
      git(host, 'commit', '--allow-empty', '-m', 'Another push');
      git(host, 'push', 'origin', BRANCH);
    };

    const response = await rebase();

    expect(remoteHead()).not.toBe(pushedHead);
    expect(response.status).toBe(409);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
  });

  it('does not rebase while the session holds a commit it never pushed', async () => {
    await writeFile(path.join(checkout, 'feature.txt'), 'unpushed work\n');
    git(checkout, 'commit', '-am', 'Unpushed work');
    const unpushed = git(checkout, 'rev-parse', 'HEAD');

    const response = await rebase();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: expect.stringMatching(/never pushed/) });
    // GitLab was never asked: a rebase there would strand the unpushed commit.
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    expect(remoteHead()).toBe(pushedHead);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(unpushed);
    // A refused rebase gives the checkout back: the agent is not left waiting.
    await expect(agentReachesItsNextStep()).resolves.toBeUndefined();
  });

  /** The session's agent reaching its next step: every Factory run passes this processor before a model call. */
  function agentReachesItsNextStep(): Promise<undefined> {
    const requestContext = new RequestContext();
    requestContext.set('controller', { sessionId: session.sessionId });
    return new FactoryCheckoutHoldProcessor().processInputStep({ requestContext } as never);
  }

  it('makes an agent run that starts while GitLab is rebasing wait for the rebased checkout', async () => {
    // Someone messages the session mid-rebase; its agent goes on to commit.
    let agentTurn: Promise<string> | undefined;
    whileGitLabRebases = () => {
      agentTurn = agentReachesItsNextStep().then(async () => {
        const startedOn = git(checkout, 'rev-parse', 'HEAD');
        await writeFile(path.join(checkout, 'feature.txt'), 'agent follow-up\n');
        git(checkout, 'commit', '-am', 'Agent follow-up');
        return startedOn;
      });
    };

    const response = await rebase();
    const rebasedHead = remoteHead();

    // Had the agent run on, its commit on the old head would have stopped the checkout from following.
    await expect(response.json()).resolves.toEqual({ rebased: true, headSha: rebasedHead, checkoutSynced: true });
    expect(agentTurn).toBeDefined();
    await expect(agentTurn).resolves.toBe(rebasedHead);
    // The agent's work sits on the rebased branch and pushes without force.
    git(checkout, 'push', 'origin', BRANCH);
    expect(git(origin, 'rev-list', '--count', `${rebasedHead}..refs/heads/${BRANCH}`)).toBe('1');
  });

  /** Whether the session's agent is still held a moment after it tries to take its next step. */
  async function agentIsHeld(): Promise<boolean> {
    const held = Symbol('held');
    const outcome = await Promise.race([
      agentReachesItsNextStep(),
      new Promise<typeof held>(resolve => setTimeout(() => resolve(held), 50)),
    ]);
    return outcome === held;
  }

  async function enableSandboxReplacement(onDestroy?: () => Promise<void>) {
    await sourceControl.sessions.setSandbox({ id: session.id, sandboxId: 'vm-1', sandboxWorkdir: checkout });
    class RemoteSandbox extends MastraSandbox {
      readonly id = 'vm-1';
      readonly name = 'Remote test sandbox';
      status: ProviderStatus = 'pending';
      readonly provider = 'test';
      async restart() {
        throw Object.assign(new Error('Sandbox gone'), { status: 410 });
      }
      async destroy() {
        await onDestroy?.();
      }
    }
    class RemoteProvider extends FactorySandbox {
      readonly provider = 'test';
      create() {
        return new RemoteSandbox({ name: 'Remote test sandbox' });
      }
    }
    app = factoryServer({
      sessionRetirement: new SessionRetirementCoordinator({ sandbox: new RemoteProvider() }),
      sandboxRestartSupported: true,
      sandboxRecreateSupported: true,
    });
  }

  const sandboxRequest = (action: 'recreate' | 'restart') =>
    app.request(`/web/user-sessions/${session.sessionId}/sandbox/${action}`, {
      method: 'POST',
      headers: { 'x-test-user': OWNER.workosId },
    });

  it.each(['recreate', 'restart'] as const)(
    'keeps the original checkout for a pending rebase when %s would replace the VM',
    async action => {
      await enableSandboxReplacement();
      slowGitLabJob = true;
      expect((await rebase()).status).toBe(202);

      try {
        const response = await sandboxRequest(action);
        expect(response.status).toBe(409);
        expect((await sourceControl.sessions.getBySessionId(session.sessionId))?.sandboxId).toBe('vm-1');
      } finally {
        finishGitLabJob!();
        await agentReachesItsNextStep();
      }

      expect(remoteHead()).not.toBe(pushedHead);
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
      expect((await sandboxRequest(action)).status).toBe(200);
      expect((await sourceControl.sessions.getBySessionId(session.sessionId))?.sandboxId).toBeNull();
    },
  );

  it('does not start a rebase while the old sandbox is being destroyed', async () => {
    const destroying = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    await enableSandboxReplacement(() => {
      destroying.resolve();
      return finish.promise;
    });

    const replacement = sandboxRequest('recreate');
    await destroying.promise;
    try {
      expect((await rebase()).status).toBe(409);
      expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
      expect(remoteHead()).toBe(pushedHead);
    } finally {
      finish.resolve();
      expect((await replacement).status).toBe(200);
    }
  });

  it('finishes updating the checkout before automatic cleanup unloads the session', async () => {
    let headAtUnload: string | undefined;
    const sessionRetirement = new SessionRetirementCoordinator({
      unloadSession: () => {
        headAtUnload = git(checkout, 'rev-parse', 'HEAD');
      },
    });
    app = factoryServer({ sessionRetirement });
    slowGitLabJob = true;
    let cleanup: Promise<void> | undefined;
    whileGitLabRebases = () => {
      cleanup = sessionRetirement.stopSessionSandbox({
        sourceControl,
        orgId: session.orgId,
        sessionId: session.sessionId,
      });
    };

    expect((await rebase()).status).toBe(202);
    finishGitLabJob!();
    await Promise.all([agentReachesItsNextStep(), cleanup]);

    expect(remoteHead()).not.toBe(pushedHead);
    expect(headAtUnload).toBe(remoteHead());
  });

  // Technical: GitLab's job outlives the request's wait. Releasing the hold then would leave the
  // checkout on the replaced head, and a retry would refuse it as "never pushed".
  it('refuses to submit when the session changed merge requests before the attempt could be saved', async () => {
    afterPreflight = async () => {
      await sourceControl.sessionRepositories.upsert({
        sessionId: session.sessionId,
        projectRepositoryId: session.projectRepositoryId!,
        changeRequestId: '18',
      });
    };

    expect((await rebase()).status).toBe(409);
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    expect(remoteHead()).toBe(pushedHead);
    await agentReachesItsNextStep();
  });

  it('resumes after a restart between the remote rewrite and a clean checkout without dropping local edits', async () => {
    const file = path.join(checkout, 'feature.txt');
    whileGitLabRebases = () => writeFile(file, 'in progress\n');
    await expect((await rebase()).json()).resolves.toMatchObject({ checkoutSynced: false });
    await restartFactory();
    expect((await rebase()).status).toBe(409);
    expect(await readFile(file, 'utf8')).toBe('in progress\n');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    git(checkout, 'stash', 'push');
    const result = await request('/rebase', {
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: remoteHead() }),
    });
    await expect(result.json()).resolves.toMatchObject({ checkoutSynced: true });
    git(checkout, 'stash', 'pop');
    expect(await readFile(file, 'utf8')).toBe('in progress\n');
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
    expect(audited).toHaveLength(1);
  });

  async function expirePolling() {
    slowGitLabJob = true;
    polling.timeoutMs = 0;
    polling.pendingTimeoutMs = 0;
    expect((await rebase()).status).toBe(202);
    await agentReachesItsNextStep();
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
  }

  const resume = (resumeAttemptId: string) =>
    request('/rebase', { method: 'POST', body: JSON.stringify({ resumeAttemptId }) });

  it('resumes after the polling deadline without submitting another rebase, even if the target advanced', async () => {
    await expirePolling();
    const {
      rebase: { id },
    } = z
      .object({
        rebase: z.object({ status: z.literal('recoverable'), id: z.string().uuid() }),
      })
      .parse(await (await request('')).json());
    expect((await resume(id)).status).toBe(202);
    await agentReachesItsNextStep();
    finishGitLabJob!();
    git(host, 'checkout', 'main');
    git(host, 'commit', '--allow-empty', '-m', 'Next target');
    git(host, 'push', 'origin', 'main');
    staleDiff = true;

    const result = await resume(id);
    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toMatchObject({ checkoutSynced: true, headSha: remoteHead() });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
    expect((await resume(id)).status).toBe(409);
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
    expect(audited).toHaveLength(1);
  });

  it('keeps the attempt when GitLab initially reports an idle branch after accepting the request', async () => {
    jobVisible = false;
    await expirePolling();
    finishGitLabJob!();
    await expect((await rebase()).json()).resolves.toMatchObject({ checkoutSynced: true });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
  });

  it('recovers a lost acknowledgement after a restart using the pushed tip saved before submission', async () => {
    lostAcknowledgement = 'disconnect';
    let atSubmission: unknown;
    whileGitLabRebases = async () => {
      atSubmission = await sourceControl.sessionRepositories.listBySession({ sessionId: session.sessionId });
    };
    await expirePolling();
    expect(atSubmission).toMatchObject([{ pendingRebase: { previousHeadSha: pushedHead } }]);
    await restartFactory();
    // A dropped response can precede even the first visible sign of GitLab's job.
    jobVisible = false;
    expect((await rebase()).status).toBe(202);
    await agentReachesItsNextStep();
    finishGitLabJob!();
    await expect((await request('')).json()).resolves.toMatchObject({
      changeRequest: { needsRebase: false },
      rebase: { status: 'recoverable' },
    });
    expect((await rebase(MEMBER)).status).toBe(403);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    const result = await rebase();
    expect(result.status).toBe(200);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
    expect(audited).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ previousHeadSha: pushedHead, headSha: remoteHead() }),
      }),
    ]);
    await expect((await request('')).json()).resolves.not.toHaveProperty('rebase');
    git(checkout, 'commit', '--allow-empty', '-m', 'After restart');
    git(checkout, 'push', 'origin', BRANCH);
  });

  it('preserves unpushed commits made after the polling deadline and keeps recovery available across restarts', async () => {
    await expirePolling();
    await writeFile(path.join(checkout, 'feature.txt'), 'my work\n');
    git(checkout, 'commit', '-am', 'Local work');
    const localHead = git(checkout, 'rev-parse', 'HEAD');
    finishGitLabJob!();

    // A client cannot supply its own proof that this new tip was pushed.
    const forged = await request('/rebase', {
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: remoteHead(), previousHeadSha: localHead }),
    });
    expect(forged.status).toBe(400);
    const blocked = await rebase();
    await expect(blocked.json()).resolves.toMatchObject({
      checkoutSynced: false,
      error: expect.stringMatching(/never pushed/),
    });
    await restartFactory();
    expect((await rebase()).status).toBe(409);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(localHead);
    expect(await readFile(path.join(checkout, 'feature.txt'), 'utf8')).toBe('my work\n');
    // Preserve the work on a separate branch before retrying checkout sync.
    git(checkout, 'branch', 'saved-work');
    git(checkout, 'checkout', '-B', BRANCH, pushedHead);
    await expect((await rebase()).json()).resolves.toMatchObject({ checkoutSynced: true });
    expect(git(checkout, 'rev-parse', 'saved-work')).toBe(localHead);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
    expect(audited).toHaveLength(1);
  });

  it('follows a rebase GitLab only finishes after Factory stopped waiting on it', async () => {
    slowGitLabJob = true;

    const response = await rebase();

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ rebased: false, pending: true });
    // GitLab has not moved the branch yet; the session's agent and a second click both wait for it.
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    await expect(agentIsHeld()).resolves.toBe(true);
    const again = await rebase();
    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toEqual({ error: 'This session is already being rebased.' });
    // The panel reads that the rebase is still going, and follows it from there.
    await expect((await request('')).json()).resolves.toMatchObject({ rebase: { status: 'pending' } });

    finishGitLabJob!();

    await vi.waitFor(() => expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead()), { timeout: 10_000 });
    const rebasedHead = remoteHead();
    expect(rebasedHead).not.toBe(pushedHead);
    await expect(agentReachesItsNextStep()).resolves.toBeUndefined();
    await expect((await request('')).json()).resolves.toMatchObject({
      changeRequest: { needsRebase: false },
      rebase: { status: 'synced', headSha: rebasedHead },
    });
    expect(audited).toEqual([
      expect.objectContaining({
        action: 'factory.session.change_request_rebased',
        metadata: expect.objectContaining({ previousHeadSha: pushedHead, headSha: rebasedHead }),
      }),
    ]);
    // The session pushes its next commit without force.
    await writeFile(path.join(checkout, 'feature.txt'), 'feature v2\n');
    git(checkout, 'commit', '-am', 'Follow up');
    git(checkout, 'push', 'origin', BRANCH);
  });

  it.each(['disconnect', 'gateway'] as const)(
    'follows the queued job after a lost PUT response (%s)',
    async failure => {
      slowGitLabJob = true;
      lostAcknowledgement = failure;

      const response = await rebase();

      expect(response.status).toBe(202);
      await expect(agentIsHeld()).resolves.toBe(true);
      expect((await rebase()).status).toBe(409);
      finishGitLabJob!();
      await agentReachesItsNextStep();

      expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
      expect(remoteHead()).not.toBe(pushedHead);
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
      expect(audited).toHaveLength(1);
      await expect((await request('')).json()).resolves.toMatchObject({
        rebase: { status: 'synced', headSha: remoteHead() },
      });
    },
  );

  it('follows a rebase GitLab finished while its API could not be read', async () => {
    failedReadsAfterRebase = 3;

    const response = await rebase();

    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead()), { timeout: 10_000 });
    expect(remoteHead()).not.toBe(pushedHead);
    await expect(agentReachesItsNextStep()).resolves.toBeUndefined();
  });

  it('gives the checkout back when a rebase GitLab finishes late turns out to have failed', async () => {
    slowGitLabJob = true;
    await writeFile(path.join(host, 'feature.txt'), 'main wrote this first\n');
    git(host, 'add', '.');
    git(host, 'commit', '-m', 'Conflicting change on main');
    git(host, 'push', 'origin', 'main');

    expect((await rebase()).status).toBe(202);
    finishGitLabJob!();

    // The agent is let go, on the head it had: nothing was rewritten.
    await vi.waitFor(async () => expect(await agentIsHeld()).toBe(false), { timeout: 10_000 });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    expect(remoteHead()).toBe(pushedHead);
    expect(audited).toEqual([]);
    // The panel is told why, as it would have been had GitLab answered in time.
    await expect((await request('')).json()).resolves.toMatchObject({
      rebase: { status: 'failed', error: expect.stringMatching(/resolve all conflicts/) },
    });
  });

  // Technical: the request that started the rebase is long answered, so the recovery steps for a
  // checkout that could not follow can only reach the person through the next read.
  it('tells the panel how to finish a checkout that could not follow a rebase GitLab finished late', async () => {
    slowGitLabJob = true;
    // Main starts tracking a path the session holds as an untracked local file.
    await writeFile(path.join(host, 'notes.txt'), 'tracked on main\n');
    git(host, 'add', '.');
    git(host, 'commit', '-m', 'Track notes');
    git(host, 'push', 'origin', 'main');
    await writeFile(path.join(checkout, 'notes.txt'), 'local scratch\n');

    expect((await rebase()).status).toBe(202);
    finishGitLabJob!();

    await agentReachesItsNextStep();
    const result = await (await request('')).json();
    expect(result).toMatchObject({
      rebase: {
        id: expect.any(String),
        status: 'unsynced',
        headSha: remoteHead(),
        error: expect.stringMatching(/notes\.txt.*Resume checkout sync/s),
      },
    });
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    expect(await readFile(path.join(checkout, 'notes.txt'), 'utf8')).toBe('local scratch\n');
    // The collision still blocks sync on retry. The original recovery steps still apply.
    const retry = await rebase();
    expect(retry.status).toBe(409);
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
    await expect((await request('')).json()).resolves.toEqual(result);
  });

  it('expires a settled rebase even when nobody reads the panel for fifteen minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // Hand off immediately, then let the queued job finish on the next poll.
      slowGitLabJob = true;
      failedReadsAfterRebase = 1;
      expect((await rebase()).status).toBe(202);
      finishGitLabJob!();
      await vi.advanceTimersByTimeAsync(1);
      await agentReachesItsNextStep();
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());

      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await expect((await request('')).json()).resolves.not.toHaveProperty('rebase');
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs one rebase when the button is pressed twice', async () => {
    const responses = await Promise.all([rebase(), rebase()]);

    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const refused = responses.find(response => response.status === 409)!;
    await expect(refused.json()).resolves.toEqual({ error: 'This session is already being rebased.' });
    expect(gitlabRequests.filter(entry => entry.startsWith('PUT'))).toHaveLength(1);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(remoteHead());
  });

  it('does not rebase under an agent that is still working', async () => {
    agentWorking = true;

    const response = await rebase();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: expect.stringMatching(/agent is working/) });
    expect(remoteHead()).toBe(pushedHead);
  });

  it.each(['push', 'merge'] as const)(
    'does not audit a teammate’s %s as a successful rebase after a conflict',
    async action => {
      await writeFile(path.join(host, 'feature.txt'), 'conflicting change on main\n');
      git(host, 'add', '.');
      git(host, 'commit', '-m', 'Change the same file');
      git(host, 'push', 'origin', 'main');
      // A teammate advances the original branch before Factory sees the failed job. Even a
      // merge that includes the target and leaves zero divergence is not a rewrite.
      whileGitLabRebases = () => {
        if (action === 'merge') git(host, 'merge', '-s', 'ours', '--no-edit', 'origin/main');
        else git(host, 'commit', '--allow-empty', '-m', 'Concurrent push');
        git(host, 'push', 'origin', BRANCH);
      };

      const response = await rebase();

      expect(remoteHead()).not.toBe(pushedHead);
      expect(response.status).toBe(409);
      expect(audited).toEqual([]);
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    },
  );

  it('reports a conflict GitLab cannot rebase through and leaves the checkout alone', async () => {
    // Main and the branch now change the same file.
    await writeFile(path.join(host, 'feature.txt'), 'main wrote this first\n');
    git(host, 'add', '.');
    git(host, 'commit', '-m', 'Conflicting change on main');
    git(host, 'push', 'origin', 'main');

    const response = await rebase();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: expect.stringMatching(/resolve all conflicts/) });
    expect(remoteHead()).toBe(pushedHead);
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(pushedHead);
    expect(audited).toEqual([]);
    await restartFactory();
    await expect((await request('')).json()).resolves.not.toHaveProperty('rebase');
  });

  it('refuses a teammate who neither owns the session nor administers the organization', async () => {
    await expect((await request('', {}, MEMBER)).json()).resolves.toMatchObject({ canRebase: false });

    const response = await rebase(MEMBER);

    expect(response.status).toBe(403);
    expect(remoteHead()).toBe(pushedHead);
  });

  // Technical: the hold that keeps the agent off the checkout lives in one process, so a deployment
  // where another process can run the same session does not offer the rebase at all.
  it('does not offer or run a rebase in a deployment with several Factory processes', async () => {
    const replica = factoryServer({ crossProcess: true });
    const path = `/web/user-sessions/${session.sessionId}`;
    const headers = { 'x-test-user': OWNER.workosId };

    await expect((await replica.request(`${path}/change-request`, { headers })).json()).resolves.toMatchObject({
      changeRequest: { needsRebase: true },
      canRebase: false,
    });
    const response = await replica.request(`${path}/change-request/rebase`, { method: 'POST', headers });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: expect.stringMatching(/several processes/) });
    expect(gitlabRequests.some(entry => entry.startsWith('PUT'))).toBe(false);
    expect(remoteHead()).toBe(pushedHead);
  });

  it('has nothing to rebase for a session that opened no merge request', async () => {
    const plain = await sourceControl.sessions.create({
      sessionId: 'session-without-mr',
      factoryProjectId: session.factoryProjectId!,
      projectRepositoryId: session.projectRepositoryId!,
      orgId: 'org-1',
      userId: OWNER.workosId,
      branch: 'factory/other',
      baseBranch: 'main',
      visibility: 'org',
    });

    const read = await app.request(`/web/user-sessions/${plain.sessionId}/change-request`);
    await expect(read.json()).resolves.toEqual({ changeRequest: null, canRebase: false });
    const response = await app.request(`/web/user-sessions/${plain.sessionId}/change-request/rebase`, {
      method: 'POST',
    });
    expect(response.status).toBe(409);
  });
});
