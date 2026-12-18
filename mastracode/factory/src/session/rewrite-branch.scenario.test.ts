import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Workspace } from '@mastra/core/workspace';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { FACTORY_INTERACTIVE_KEY } from '../auth.js';
import { compileBoardDefinition } from '../boards/define-board.js';
import { GitLabApiClient } from '../integrations/gitlab/api.js';
import {
  subscribeToMergeRequest,
  listMergeRequestSubscriptionsForThread,
} from '../integrations/gitlab/subscriptions.js';
import { buildGitLabVersionControl } from '../integrations/gitlab/version-control.js';
import { createProjectSessionsReader } from '../routes/project-sessions.js';
import { buildSourceControlSessionRoutes } from '../routes/source-control-sessions.js';
import { fakeRouteAuth, mountApiRoutes } from '../routes/test-utils.js';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import { LiveSessions } from './live-sessions.js';
import { rewriteApprovalContext } from './rewrite-approval.js';
import { createSourceControlTools } from './source-control-tools.js';

const branch = 'factory/issue-1';
const token = 'test-gitlab-credential';
const owner = { workosId: 'owner', organizationId: 'org' };
const run = promisify(execFile);

// Invoking tests from a hook must never redirect a fixture command to the caller's repository.
function gitEnvironment() {
  const env = { ...process.env };
  const local = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
  for (const name of local.trim().split('\n')) delete env[name];
  return env;
}

// Serve a real Git repository over authenticated smart HTTPS. Only GitLab's MR API
// is simulated. In particular Git itself enforces leases and protected refs.
async function serveGit(root: string, env: NodeJS.ProcessEnv) {
  const cert = join(root, 'server.crt');
  const key = join(root, 'server.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'pipe' },
  );
  const auth = 'Basic ' + Buffer.from('oauth2:' + token).toString('base64');
  const requests: string[] = [];
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    const url = new URL(req.url!, 'https://127.0.0.1');
    if (req.headers.authorization !== auth || !url.pathname.startsWith('/acme/app.git/')) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Git"' }).end();
      return;
    }
    requests.push(url.pathname);
    const input: Buffer[] = [];
    for await (const chunk of req) input.push(chunk);
    const body = Buffer.concat(input);
    const output = execFileSync('git', ['http-backend'], {
      input: body,
      env: {
        ...env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: 'oauth2',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'],
        CONTENT_LENGTH: String(body.length),
      },
    });
    const split = output.indexOf('\r\n\r\n');
    for (const line of output.subarray(0, split).toString().split('\r\n')) {
      const [name, ...parts] = line.split(':');
      if (name === 'Status') res.statusCode = parseInt(parts.join(':').trim(), 10);
      else res.setHeader(name!, parts.join(':').trim());
    }
    res.end(output.subarray(split + 4));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing Git listener');
  return { baseUrl: 'https://127.0.0.1:' + address.port, cert, requests };
}

async function scenario(local = false) {
  const root = await mkdtemp(join(tmpdir(), 'factory-rewrite-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cleanEnv = gitEnvironment();
  const { baseUrl, cert, requests } = await serveGit(root, cleanEnv);
  const origin = join(root, 'acme/app.git');
  const checkout = join(root, 'app');
  const host = join(root, 'host');
  const env = {
    ...cleanEnv,
    HOME: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_SSL_CAINFO: cert,
    GIT_AUTHOR_NAME: 'Dev',
    GIT_AUTHOR_EMAIL: 'dev@example.org',
    GIT_COMMITTER_NAME: 'Dev',
    GIT_COMMITTER_EMAIL: 'dev@example.org',
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(root, 'init', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', origin, host);
  const file = join(checkout, 'file');
  await writeFile(join(host, 'file'), 'original\n');
  git(host, 'add', 'file');
  git(host, 'commit', '-m', 'base');
  git(host, 'push', 'origin', 'main');
  git(root, 'clone', origin, checkout);
  git(checkout, 'switch', '-c', branch);
  await writeFile(file, 'feature\n');
  git(checkout, 'commit', '-am', 'feature');
  git(checkout, 'push', 'origin', branch);
  const remote = () => git(origin, 'rev-parse', 'refs/heads/' + branch);
  const previous = remote();
  git(checkout, 'remote', 'set-url', 'origin', baseUrl + '/acme/app.git');
  await writeFile(join(host, 'file'), 'main\n');
  git(host, 'commit', '-am', 'new base');
  git(host, 'push', 'origin', 'main');
  const target = git(host, 'rev-parse', 'main');

  const db = await createSharedFactoryDatabaseForTests();
  let seed = await db.connect('initial');
  let storage = seed.sourceControl.forIntegration('gitlab');
  const connection = { type: 'oauth' as const, accessToken: 'gitlab-connection:connection-1' };
  const mr = { source_branch: branch, source_project_id: 101, target_branch: 'main', state: 'opened' };
  const api = new GitLabApiClient({
    baseUrl,
    accessToken: token,
    fetchImpl: async (url, init) => {
      if (init?.method !== 'GET' || !new URL(String(url)).pathname.endsWith('/merge_requests/17'))
        throw new Error('Unexpected GitLab operation');
      return Response.json({
        id: 1001,
        iid: 17,
        project_id: 101,
        title: 'Work',
        web_url: baseUrl + '/acme/app/-/merge_requests/17',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-02T00:00:00Z',
        sha: remote(),
        ...mr,
      });
    },
  });
  const versionControl = buildGitLabVersionControl({
    contextForConnection: async () => ({
      api,
      connection,
      host: new URL(baseUrl).host,
      webBaseUrl: baseUrl,
      repositoryAccessToken: async () => token,
    }),
  });
  versionControl.initialize({ storage });
  const orgId = local ? 'local' : 'org',
    userId = local ? 'local' : 'owner',
    sessionId = 'session';
  const installation = await versionControl.registerInstallation({
    orgId,
    userId,
    installation: {
      externalId: 'connection-1',
      accountName: 'acme',
      accountType: 'group',
      metadata: { connection, scope: 'group' },
    },
  });
  const [repository] = await versionControl.registerRepositories({
    orgId,
    installationId: installation.id,
    repositories: [{ externalId: '101', slug: 'acme/app', defaultBranch: 'main', metadata: { archived: false } }],
  });
  const project = await seed.projects.create({ orgId, userId, input: { name: 'Demo' } });
  const factoryProjectId = project.id;
  const link = await storage.connections.create({
    orgId,
    factoryProjectId,
    installationId: installation.id,
    createdByUserId: userId,
  });
  const { id: projectRepositoryId } = await storage.projectRepositories.link({
    orgId,
    connectionId: link.id,
    repositoryId: repository!.id,
  });
  const session = await storage.sessions.create({
    sessionId,
    orgId,
    userId,
    projectRepositoryId,
    factoryProjectId,
    branch,
    baseBranch: 'main',
    visibility: 'org',
  });
  const row = await storage.sessionRepositories.upsert({
    sessionId,
    projectRepositoryId,
    branch,
    changeRequestId: '17',
    changeRequestUrl: baseUrl + '/acme/app/-/merge_requests/17',
  });
  const thread = { orgId, sessionId, threadId: 'thread' };
  const subscription = await subscribeToMergeRequest(
    {
      ...thread,
      resourceId: sessionId,
      ownerId: userId,
      source: 'auto-create-change-request',
      host: new URL(baseUrl).host,
      projectId: '101',
      projectPath: 'acme/app',
      projectRepositoryId,
      installationExternalId: 'connection-1',
      changeRequestId: '17',
    },
    seed.integrations.forIntegration('gitlab'),
  );
  const subscriptions = () =>
    listMergeRequestSubscriptionsForThread(thread, seed.integrations.forIntegration('gitlab'));
  const observed: unknown[] = [];
  const sandbox = {
    id: 'real-git',
    provider: 'test',
    async executeCommand(command: string, args: string[] = [], options?: { env?: Record<string, string> }) {
      observed.push(args);
      try {
        const result = await run(command, args, { cwd: root, env: { ...env, ...options?.env }, timeout: 10000 });
        return { ...result, exitCode: 0 };
      } catch (e) {
        const error = e as { stdout: string; stderr: string; code: number };
        return { stdout: error.stdout, stderr: error.stderr, exitCode: error.code };
      }
    },
  };
  const audit = {
    emitAgent: async (event: { input: unknown }) => {
      observed.push(event.input);
    },
  };
  const ctx = new RequestContext();
  ctx.set('user', { workosId: userId, organizationId: orgId });
  ctx.set(FACTORY_INTERACTIVE_KEY, true);
  ctx.set('controller', {
    sessionId,
    threadId: 'thread',
    resourceId: sessionId,
    getState: () => ({ factoryProjectId, projectRepositoryId, yolo: true }),
  });
  let suspended: unknown;
  const boards = new Map();
  const bind = async (grant: boolean, phase = 'make') => {
    boards.set(
      'delivery',
      compileBoardDefinition({
        id: 'delivery',
        name: 'Delivery',
        initialPhase: 'todo',
        phases: {
          todo: { name: 'Todo', kind: 'resting', nextPhases: ['make', 'planning'] },
          make: {
            name: 'Building',
            kind: 'working',
            runner: { context: 'work' },
            nextPhases: ['review', 'done'],
            tools: grant ? ['source_control_rewrite_branch'] : [],
          },
          planning: {
            name: 'Planning',
            kind: 'working',
            runner: { context: 'work', skill: 'factory-plan' },
            nextPhases: ['make'],
            tools: phase === 'planning' ? ['source_control_rewrite_branch'] : [],
          },
          review: {
            name: 'Review',
            kind: 'working',
            runner: { context: 'review' },
            nextPhases: ['done'],
            tools: phase === 'review' ? ['source_control_rewrite_branch'] : [],
          },
          done: { name: 'Done', kind: 'terminal' },
        },
      } as Parameters<typeof compileBoardDefinition>[0]),
    );
    ctx.set(FACTORY_INTERACTIVE_KEY, false);
    const { binding } = await seed.workItems.prepareRunStart({
      orgId,
      userId,
      factoryProjectId,
      role: phase === 'review' ? 'review' : 'work',
      workItem: {
        input: {
          board: 'delivery',
          externalSource: { integrationId: 'gitlab', type: 'issue', externalId: 'gitlab-issue:1' },
          title: 'Repair branch',
          stages: [phase],
          sessions: {},
          metadata: { authorTrusted: true, repository: 'acme/app', openPullRequestNumber: 17 },
        },
      },
      session: { sessionId, branch, threadId: 'thread' },
      resourceId: sessionId,
      kickoffKey: 'start',
      kickoffMessage: null,
    });
    return () =>
      seed.workItems.revokeRunBinding({ orgId, factoryProjectId, bindingId: binding.id, revokedAt: new Date() });
  };
  const throughHttp = async (
    resume: (resumeData: unknown) => Promise<unknown>,
    actor: object = owner,
    options: {
      parked?: boolean;
      callId?: string;
      proposalId?: string | null;
      controller?: Parameters<typeof buildSourceControlSessionRoutes>[0]['controller'];
      live?: LiveSessions;
    } = {},
  ) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (!local) c.set('factoryAuthUser' as never, actor as never);
      await next();
    });
    app.use(
      '*',
      rewriteApprovalContext(
        local ? undefined : ({} as never),
        storage,
        (sessionId, toolCallId) => options.live?.parked(sessionId, toolCallId)?.toolName,
      ),
    );
    if (options.controller) {
      const sourceControls = [storage];
      mountApiRoutes(
        app,
        buildSourceControlSessionRoutes({
          auth: fakeRouteAuth({ enabled: !local }),
          sourceControls,
          controller: options.controller,
          projects: seed.projects,
          memorySettings: seed.memorySettings,
          projectSessions: createProjectSessionsReader({ sourceControls }),
        }),
      );
    }
    app.post('*', async c => {
      try {
        const body = await c.req.json();
        return c.json((await resume(body.resumeData)) as object);
      } catch (e) {
        return c.json({ error: String(e) }, 409);
      }
    });
    const proposalId =
      options.proposalId === undefined
        ? (suspended as { id?: string } | undefined)?.id
        : (options.proposalId ?? undefined);
    const response = await app.request(
      options.parked
        ? '/web/user-sessions/session/parked-approval'
        : '/api/agent-controller/code/sessions/session/tool-suspension',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          toolCallId: options.callId ?? 'call-1',
          ...(options.parked
            ? { decision: 'approve', proposalId }
            : { resumeData: { action: 'approved', proposalId } }),
        }),
      },
    );
    const result = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(result.error);
    return result;
  };
  const toolsFor = (
    requestContext: RequestContext,
    sessionSandbox?: Parameters<typeof createSourceControlTools>[0]['sessionSandbox'],
  ) =>
    createSourceControlTools({
      requestContext,
      sessionSandbox,
      boards,
      providers: [{ id: 'gitlab', storage, versionControl }],
      audit: audit as never,
      workItems: seed.workItems,
    });
  const call = async (name: string, input: unknown = {}, answer?: string, suspendPayload = suspended) => {
    const tools = await toolsFor(ctx);
    const tool = tools[name];
    if (!tool) throw new Error('Unavailable session tool ' + name);
    const result = await (tool.execute as any)(input, {
      requestContext: ctx,
      workspace: { sandbox },
      agent: {
        toolCallId: 'call-1',
        suspend: async (payload: unknown) => {
          suspended = payload;
        },
        ...(answer
          ? { resumeData: { action: answer, proposalId: (suspendPayload as { id: string }).id }, suspendPayload }
          : {}),
      },
    });
    observed.push(result, suspended);
    return result;
  };
  const fetchBranch = () => call('source_control_fetch_branch');
  const head = () => git(checkout, 'rev-parse', 'HEAD');
  const rebase = async () => {
    const prepared = await fetchBranch();
    expect(prepared).toMatchObject({ expectedHead: previous, targetHead: target });
    expect(() => git(checkout, 'rebase', target)).toThrow();
    await writeFile(file, 'feature and main\n');
    git(checkout, 'add', 'file');
    git(checkout, '-c', 'core.editor=true', 'rebase', '--continue');
    return { expectedHead: previous, commit: head() };
  };
  const restart = async () => {
    seed = await db.connect('restart');
    storage = seed.sourceControl.forIntegration('gitlab');
    versionControl.initialize({ storage });
  };
  const approveDirect = (input: unknown, actor?: object, options?: { callId?: string; proposalId?: string | null }) =>
    throughHttp(() => call('source_control_rewrite_branch', input, 'approved'), actor, options);
  return {
    toolsFor,
    bind,
    approveDirect,
    subscription,
    subscriptions,
    throughHttp,
    sandbox,
    git,
    host,
    checkout,
    origin,
    remote,
    previous,
    requests,
    ctx,
    fetchBranch,
    call,
    head,
    rebase,
    observed,
    restart,
    row,
    session,
    mr,
    repositories: () => storage.sessionRepositories,
    get suspended() {
      return suspended;
    },
    currentRow: async () => (await storage.sessionRepositories.listBySession({ sessionId }))[0],
  };
}

describe('GitLab branch repair through a Factory session', () => {
  it.each(['direct', 'restart', 'parked', 'admin', 'local', 'local-parked'])(
    'parks a real agent with automatic approvals on and resumes only the approved call (%s)',
    async path => {
      const s = await scenario(path.startsWith('local'));
      const parked = ['parked', 'admin', 'local-parked'].includes(path);
      const input = await s.rebase();
      // A previous request using the very same call ID cannot answer this run, even after a restart.
      await s.call('source_control_rewrite_branch', input);
      const oldId = (s.suspended as { id: string }).id;
      const storage = new InMemoryStore();
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      let turns = 0;
      const model = new MastraLanguageModelV2Mock({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'response-metadata', id: 'mock', modelId: 'mock', timestamp: new Date(0) });
              if (turns++ === 0) {
                controller.enqueue({
                  type: 'tool-call',
                  toolCallId: 'call-1',
                  toolName: 'source_control_rewrite_branch',
                  input: JSON.stringify(input),
                });
                controller.enqueue({ type: 'finish', finishReason: 'tool-calls', usage });
              } else {
                controller.enqueue({ type: 'text-start', id: 't' });
                controller.enqueue({ type: 'text-delta', id: 't', delta: 'done' });
                controller.enqueue({ type: 'text-end', id: 't' });
                controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
              }
              controller.close();
            },
          }),
        }),
      });
      const memory = new MockMemory({ storage });
      let live: LiveSessions;
      async function open(threadId?: string) {
        const workspace = new Workspace({ name: 'session', sandbox: s.sandbox as never });
        const sessionSandbox = async (id: string): Promise<Workspace['sandbox']> =>
          (await controller.getSession(id))?.getWorkspace()?.sandbox;
        const agent = new Agent({
          id: 'repair',
          name: 'repair',
          instructions: 'Work on the session branch.',
          model,
          memory,
          tools: async ({ requestContext }) => s.toolsFor(requestContext, sessionSandbox) as never,
        });
        const mastra = new Mastra({ agents: { repair: agent }, storage, logger: false });
        const controller = new AgentController({
          id: 'code',
          workspace,
          storage,
          initialState: { yolo: true },
          modes: [{ id: 'build', name: 'Build', default: true, agent: mastra.getAgent('repair') }],
        });
        await controller.init();
        live = new LiveSessions(controller);
        return controller.createSession({
          id: 'session',
          resourceId: 'session',
          ownerId: s.session.userId,
          threadId,
        } as never);
      }
      let session = await open();
      await session.thread.create();
      const context = () => {
        const context = new RequestContext();
        context.set('user', { workosId: s.session.userId, organizationId: s.session.orgId });
        context.set(FACTORY_INTERACTIVE_KEY, true);
        return context;
      };
      const events: unknown[] = [];
      session.subscribe(event => {
        if (['error', 'tool_end', 'tool_suspended', 'tool_approval_required'].includes(event.type)) events.push(event);
      });
      await session.sendMessage({ content: 'Publish the rebased branch', requestContext: context() });
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool_suspended', toolName: 'source_control_rewrite_branch' }),
      );
      expect(s.remote()).toBe(s.previous);
      const pending = events.find(event => (event as { type: string }).type === 'tool_suspended') as {
        suspendPayload: { id: string };
      };
      const proposalId = pending.suspendPayload.id;
      expect(live!.parked('session', 'call-1')?.rewrite).toMatchObject({
        proposalId,
        toolCallId: 'call-1',
        reason: expect.stringContaining(input.commit),
      });
      expect(pending.suspendPayload).toMatchObject({
        resumeSchema: { properties: { proposalId: { const: proposalId } } },
      });
      if (path === 'restart') {
        await s.restart();
        session = await open(session.thread.getId()!);
        session.subscribe(event => {
          if (['error', 'tool_end', 'tool_suspended', 'tool_approval_required'].includes(event.type))
            events.push(event);
        });
        await session.restoreStoredToolSuspension('call-1');
      }
      const answer = (id: string | null, actor = owner) =>
        s.throughHttp(
          async resumeData => {
            if (parked) throw new Error('Expected the real parked approval route');
            const claim = session.claimToolSuspension('call-1');
            if (!claim.accepted) throw new Error('Could not claim branch approval');
            try {
              await session.respondToToolSuspension({ address: claim.address, requestContext: context(), resumeData });
            } finally {
              session.releaseToolResponse(claim.claimKey);
            }
            return { ok: true };
          },
          path === 'admin'
            ? { ...owner, workosId: 'admin', organizationRoles: { org: ['admin'] }, rolesReported: true }
            : actor,
          { parked, live, proposalId: id, controller: { getSession: async () => session } as never },
        );
      if (path === 'parked') {
        await expect(answer(proposalId, { ...owner, workosId: 'follower' })).rejects.toThrow(/direct approval/);
        // Even without a live index, a decision-only request cannot claim a rewrite through the parked route.
        await expect(
          s.throughHttp(
            async () => {
              throw new Error('Expected parked route');
            },
            owner,
            {
              parked: true,
              proposalId: null,
              controller: { getSession: async () => session } as never,
            },
          ),
        ).rejects.toThrow(/direct approval/);
      }
      await expect(answer(null)).rejects.toThrow(/proposal/);
      expect(proposalId).not.toBe(oldId);
      await expect(answer(oldId)).rejects.toThrow(/proposal/);
      expect(s.remote()).toBe(s.previous);
      await answer(proposalId);
      expect(s.remote(), JSON.stringify(events)).toBe(input.commit);
      expect(session.claimToolSuspension('call-1').accepted).toBe(false);
    },
    30000,
  );
});

describe('GitLab branch rewrite safeguards', () => {
  let s: Awaited<ReturnType<typeof scenario>>;
  beforeEach(async () => {
    s = await scenario();
  });

  it('fetches the target over authenticated HTTPS and holds a locally resolved rewrite for approval even with auto approval', async () => {
    const input = await s.rebase();
    expect(s.requests).toContain('/acme/app.git/git-upload-pack');
    await s.call('source_control_rewrite_branch', input);
    expect(s.suspended).toMatchObject({ ...input, branch, repository: 'acme/app' });
    expect(s.remote()).toBe(s.previous);
  });

  it('resumes a one-time approval after a restart, keeps the same subscribed MR and pushes normally next', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    await s.restart();
    const answers = await Promise.allSettled([s.approveDirect(input), s.approveDirect(input)]);
    expect(answers.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(s.remote()).toBe(input.commit);
    expect(s.requests.filter(path => path.endsWith('git-receive-pack'))).toHaveLength(1);
    await expect(s.approveDirect(input)).rejects.toThrow(/proposal/);
    s.git(s.checkout, 'commit', '--allow-empty', '-m', 'next commit');
    await expect(s.call('source_control_push_branch')).resolves.toMatchObject({ pushed: true, commit: s.head() });
    expect(s.remote()).toBe(s.head());
    await expect(s.currentRow()).resolves.toMatchObject({
      id: s.row.id,
      branch,
      changeRequestId: '17',
      changeRequestUrl: s.row.changeRequestUrl,
    });
    await expect(s.subscriptions()).resolves.toEqual([s.subscription]);
    const visible = JSON.stringify(s.observed);
    expect(visible).not.toContain(token);
    expect(visible).not.toContain(Buffer.from('oauth2:' + token).toString('base64'));
    expect(s.observed).toContainEqual(
      expect.objectContaining({
        action: 'factory.agent.push',
        metadata: expect.objectContaining({
          previousHead: s.previous,
          commit: input.commit,
          authorization: 'approval',
          approver: 'owner',
        }),
      }),
    );
  });

  it('spends a pending approval only once across independent database connections', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    const first = s.repositories();
    const pending = (await s.currentRow())!.branchRewrite!;
    await s.restart();
    const consume = { id: s.row.id, branch, changeRequestId: '17', expectedId: pending.id, next: null };
    const results = await Promise.all([
      first.changeBranchRewrite(consume),
      s.repositories().changeBranchRewrite(consume),
    ]);
    expect(results.sort()).toEqual([false, true]);
    await expect(s.approveDirect(input)).rejects.toThrow(/proposal/);
    expect(s.remote()).toBe(s.previous);
  });

  it('rejects an old direct answer when a later proposal reuses its tool call ID', async () => {
    const first = await s.rebase();
    await s.call('source_control_rewrite_branch', first);
    const oldId = (s.suspended as { id: string }).id;
    s.git(s.checkout, 'commit', '--allow-empty', '-m', 'new proposal');
    const current = { ...first, commit: s.head() };
    await s.call('source_control_rewrite_branch', current);
    const currentId = (s.suspended as { id: string }).id;
    expect(currentId).not.toBe(oldId);
    await s.restart();
    // The controller would resolve this reused call ID to the new suspension.
    // Only the HTTP request can tell us which one the person actually saw.
    for (const proposalId of [oldId, null, 'malformed']) {
      await expect(s.approveDirect(current, owner, { proposalId })).rejects.toThrow(/proposal/);
      expect(s.remote()).toBe(first.expectedHead);
      expect((await s.currentRow())?.branchRewrite?.id).toBe(currentId);
    }
    await s.approveDirect(current, owner, { proposalId: currentId });
    expect(s.remote()).toBe(current.commit);
  });

  it('checks the proposal again if a new prompt appears after the HTTP check', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    await expect(
      s.throughHttp(async () => {
        await s.call('source_control_rewrite_branch', input);
        return s.call('source_control_rewrite_branch', input, 'approved');
      }),
    ).rejects.toThrow(/direct approval/);
    expect(s.remote()).toBe(s.previous);
    await s.approveDirect(input);
    expect(s.remote()).toBe(input.commit);
  });

  it('rejects a previous suspension even if the tool call ID and proposed commits are reused', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    const previous = s.suspended;
    await s.call('source_control_rewrite_branch', input);
    await expect(
      s.throughHttp(() => s.call('source_control_rewrite_branch', input, 'approved', previous)),
    ).rejects.toThrow(/stale/);
    expect(s.remote()).toBe(s.previous);
    await s.approveDirect(input);
    expect(s.remote()).toBe(input.commit);
  });

  it('cannot use a synthetic approval, a follower, a different tenant, a key or another tool call', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    await expect(s.call('source_control_rewrite_branch', input, 'approved')).rejects.toThrow(/direct approval/);
    await expect(s.approveDirect(input, { ...owner, workosId: 'follower' })).rejects.toThrow(/direct approval/);
    await expect(s.approveDirect(input, { ...owner, organizationId: 'elsewhere' })).rejects.toThrow(/direct approval/);
    await expect(s.approveDirect(input, { ...owner, apiKeyPermissions: ['factory:manage'] })).rejects.toThrow(
      /direct approval/,
    );
    await expect(s.approveDirect(input, owner, { callId: 'different' })).rejects.toThrow(/proposal/);
    expect(s.remote()).toBe(s.previous);
    await s.approveDirect(input);
    expect(s.remote()).toBe(input.commit);
  });

  it.each([{ source_project_id: 202 }, { source_branch: 'other' }, { state: 'closed' }, { target_branch: 'release' }])(
    'rechecks the merge request before honoring a suspended approval (%o)',
    async changed => {
      const input = await s.rebase();
      await s.call('source_control_rewrite_branch', input);
      Object.assign(s.mr, changed);
      await expect(s.approveDirect(input)).rejects.toThrow();
      expect(s.remote()).toBe(s.previous);
      expect(s.head()).toBe(input.commit);
    },
  );

  it('refuses a different checkout before sending any Git credential', async () => {
    s.git(s.checkout, 'remote', 'set-url', 'origin', 'https://example.org/other.git');
    await expect(s.fetchBranch()).rejects.toThrow(/does not match/);
    expect(s.requests).toEqual([]);
  });

  it('can abort an interrupted rebase and continue with the same session and remote tip', async () => {
    const { targetHead } = await s.fetchBranch();
    expect(() => s.git(s.checkout, 'rebase', targetHead)).toThrow();
    await s.restart();
    await expect(s.fetchBranch()).rejects.toThrow(/abort/);
    s.git(s.checkout, 'rebase', '--abort');
    expect(s.head()).toBe(s.previous);
    expect(s.remote()).toBe(s.previous);
    expect((await s.rebase()).expectedHead).toBe(s.previous);
  });

  it('keeps dirty files and rejects the wrong branch or an untrusted session before approval', async () => {
    const input = await s.rebase();
    const path = join(s.checkout, 'file');
    await writeFile(path, 'pending work');
    await expect(s.call('source_control_rewrite_branch', input)).rejects.toThrow(/tracked edits/);
    expect(await readFile(path, 'utf8')).toBe('pending work');
    s.git(s.checkout, 'switch', '-c', 'different');
    await expect(s.call('source_control_rewrite_branch', input)).rejects.toThrow(/session branch/);
    s.ctx.set('controller', { sessionId: 'session', getState: () => ({ untrustedCheckout: true }) });
    await expect(s.fetchBranch()).rejects.toThrow(/trusted authoring/);
    expect(s.suspended).toBeUndefined();
    expect(s.remote()).toBe(s.previous);
  });

  it('rejects a fabricated lease and a tip that omits the target', async () => {
    const { expectedHead } = await s.fetchBranch();
    s.git(s.checkout, 'commit', '--allow-empty', '-m', 'not rebased');
    const commit = s.head();
    await expect(
      s.call('source_control_rewrite_branch', { expectedHead: commit, commit: expectedHead }),
    ).rejects.toThrow(/pre-rebase fetch/);
    await expect(s.call('source_control_rewrite_branch', { expectedHead, commit })).rejects.toThrow(/fetched target/);
    expect(s.suspended).toBeUndefined();
    expect(s.remote()).toBe(expectedHead);
  });

  it('does not expose credentials when the sandbox rejects a transfer', async () => {
    const execute = s.sandbox.executeCommand;
    s.sandbox.executeCommand = async (command, args, options) => {
      if (args?.includes('fetch')) throw new Error(JSON.stringify(options?.env));
      return execute(command, args, options);
    };
    await expect(s.fetchBranch()).rejects.toThrow(/^GitLab fetch failed. Check the remote branch before retrying\.$/);
    expect(s.remote()).toBe(s.previous);
  });

  it('keeps ordinary pushes fast-forward only', async () => {
    const input = await s.rebase();
    await expect(s.call('source_control_push_branch')).rejects.toThrow();
    expect(s.remote()).toBe(s.previous);
    expect(s.head()).toBe(input.commit);
  });

  it('never accepts a declined response or a later replay', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    await expect(s.call('source_control_rewrite_branch', input, 'rejected')).rejects.toThrow(/declined/);
    await expect(s.approveDirect(input)).rejects.toThrow();
    expect(s.remote()).toBe(s.previous);
  });

  it('refuses background turns without a grant and permits an explicitly granted builder', async () => {
    const input = await s.rebase();
    s.ctx.set(FACTORY_INTERACTIVE_KEY, false);
    await expect(s.call('source_control_rewrite_branch', input)).rejects.toThrow(/interactively/);
    await s.bind(true);
    await expect(s.call('source_control_rewrite_branch', input)).resolves.toMatchObject({ pushed: true });
    expect(s.remote()).toBe(input.commit);
    expect(s.suspended).toBeUndefined();
  });

  it.each(['make', 'planning', 'review'])(
    'denies rewrites for ungranted builders, planners and reviewers (%s)',
    async phase => {
      await s.bind(false, phase);
      const input = await s.rebase();
      await expect(s.call('source_control_rewrite_branch', input)).rejects.toThrow(/explicitly granting/);
      expect(s.remote()).toBe(s.previous);
    },
  );

  it('keeps the original lease after another push and a background fetch, even when the MR API lags', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    s.git(s.host, 'fetch', 'origin');
    s.git(s.host, 'switch', '-c', branch, 'origin/' + branch);
    s.git(s.host, 'commit', '--allow-empty', '-m', 'someone else');
    s.git(s.host, 'push', 'origin', branch);
    const newer = s.remote();
    s.git(s.checkout, 'fetch', s.origin, '+refs/heads/' + branch + ':refs/remotes/origin/' + branch);
    Object.assign(s.mr, { sha: s.previous });
    await expect(s.approveDirect(input)).rejects.toThrow(/remote branch changed/);
    expect(s.remote()).toBe(newer);
    expect(s.head()).toBe(input.commit);
  });

  it('never automatically retries a push whose response was lost after Git accepted it', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    const execute = s.sandbox.executeCommand;
    s.sandbox.executeCommand = async (command, args, options) => {
      const result = await execute(command, args, options);
      if (args?.includes('push')) throw new Error('Lost the sandbox response');
      return result;
    };
    await expect(s.approveDirect(input)).rejects.toThrow(/Check the remote branch/);
    await s.restart();
    await expect(s.approveDirect(input)).rejects.toThrow(/proposal/);
    expect(s.remote()).toBe(input.commit);
    expect(s.head()).toBe(input.commit);
    expect(s.requests.filter(path => path.endsWith('git-receive-pack'))).toHaveLength(1);
  });

  it('withholds a lease when the session branch moves away from the remote during fetch', async () => {
    const execute = s.sandbox.executeCommand;
    s.sandbox.executeCommand = async (command, args, options) => {
      const result = await execute(command, args, options);
      if (args?.includes('fetch')) s.git(s.checkout, 'reset', '--keep', 'origin/main');
      return result;
    };
    const fetched = await s.fetchBranch();
    expect(fetched).toMatchObject({ includesRemote: false, rewritePrepared: false });
    s.git(s.checkout, 'commit', '--allow-empty', '-m', 'other work');
    await expect(
      s.call('source_control_rewrite_branch', { expectedHead: s.previous, commit: s.head() }),
    ).rejects.toThrow(/pre-rebase/);
    expect(s.remote()).toBe(s.previous);
  });

  it('stops a worker revoked during the last checkout check before sending credentials', async () => {
    const input = await s.rebase();
    const revoke = await s.bind(true);
    const execute = s.sandbox.executeCommand;
    s.sandbox.executeCommand = async (command, args, options) => {
      const result = await execute(command, args, options);
      if (args?.includes('status')) expect(await revoke()).toMatchObject({ status: 'revoked' });
      return result;
    };
    await expect(s.call('source_control_rewrite_branch', input)).rejects.toThrow(/changed|revoked/);
    expect(s.requests.some(path => path.endsWith('git-receive-pack'))).toBe(false);
    expect(s.remote()).toBe(s.previous);
    expect(s.head()).toBe(input.commit);
  });

  it('does not claim a rewrite another writer already published', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    s.git(
      s.checkout,
      'push',
      '--force-with-lease=refs/heads/' + branch + ':' + s.previous,
      s.origin,
      'HEAD:refs/heads/' + branch,
    );
    Object.assign(s.mr, { sha: s.previous });
    await expect(s.approveDirect(input)).resolves.toMatchObject({ pushed: false, upToDate: true });
    expect(s.observed).not.toContainEqual(expect.objectContaining({ action: 'factory.agent.push' }));
    expect((await s.currentRow())?.branchRewrite).toBeUndefined();
    expect(s.remote()).toBe(input.commit);
  });

  it('reports an accepted push even when preparation cleanup fails', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    const repos = s.repositories();
    const change = repos.changeBranchRewrite;
    repos.changeBranchRewrite = async update => {
      if (update.next === null) throw new Error('cleanup failed');
      return change(update);
    };
    await expect(s.approveDirect(input)).resolves.toMatchObject({ pushed: true, cleanupWarning: expect.any(String) });
    expect(s.remote()).toBe(input.commit);
    expect(s.observed).toContainEqual(expect.objectContaining({ action: 'factory.agent.push' }));
    await expect(s.approveDirect(input)).rejects.toThrow(/proposal/);
  });

  it('publishes only the approved ref without inherited GitLab push options', async () => {
    const input = await s.rebase();
    // The remote does not advertise push options. An inherited option would cause Git to refuse the push.
    s.git(s.checkout, 'config', 'push.pushOption', 'merge_request.merge_when_pipeline_succeeds');
    await s.call('source_control_rewrite_branch', input);
    await s.approveDirect(input);
    expect(s.remote()).toBe(input.commit);
  });

  it('leaves protected refs and the local rebased commit intact when the server rejects the rewrite', async () => {
    const input = await s.rebase();
    s.git(s.origin, 'config', 'receive.denyNonFastForwards', 'true');
    await s.call('source_control_rewrite_branch', input);
    await expect(s.approveDirect(input)).rejects.toThrow(/refused the rewrite/);
    expect(s.remote()).toBe(s.previous);
    expect(s.head()).toBe(input.commit);
    await expect(s.approveDirect(input)).rejects.toThrow();
    s.git(s.origin, 'config', 'receive.denyNonFastForwards', 'false');
    const original = s.suspended;
    await s.call('source_control_rewrite_branch', input);
    expect(s.suspended).not.toEqual(original);
    expect(s.remote()).toBe(s.previous);
    await s.approveDirect(input);
    expect(s.remote()).toBe(input.commit);
  });

  it('does not replace an unpushed commit added during approval or silently switch the approved commit', async () => {
    const input = await s.rebase();
    await s.call('source_control_rewrite_branch', input);
    s.git(s.checkout, 'commit', '--allow-empty', '-m', 'local work');
    const local = s.head();
    await expect(s.approveDirect({ ...input, commit: local })).rejects.toThrow(/stale/);
    await expect(s.approveDirect(input)).rejects.toThrow(/no longer/);
    expect(s.head()).toBe(local);
    expect(s.remote()).toBe(s.previous);
  });

  it('fetches a remote rewrite without moving or authorizing replacement of the old local work', async () => {
    s.git(s.checkout, 'commit', '--allow-empty', '-m', 'local work');
    const local = s.head();
    s.git(s.host, 'commit', '--allow-empty', '-m', 'external rewrite');
    s.git(s.host, 'push', '--force', 'origin', 'HEAD:refs/heads/' + branch);
    const rewritten = s.remote();
    await expect(s.fetchBranch()).resolves.toMatchObject({
      includesRemote: false,
      rewritePrepared: false,
      expectedHead: rewritten,
    });
    expect(s.head()).toBe(local);
    await expect(s.call('source_control_rewrite_branch', { expectedHead: rewritten, commit: local })).rejects.toThrow();
    s.git(s.checkout, 'rebase', '--onto', rewritten, s.previous);
    await s.call('source_control_push_branch');
    expect(s.remote()).toBe(s.head());
    expect(s.git(s.checkout, 'log', '-1', '--format=%s')).toBe('local work');
  });
});
