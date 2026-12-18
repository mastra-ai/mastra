import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LLMock } from '@copilotkit/aimock';
import { createMastraCode } from '@mastra/code-sdk';
import {
  resolveAuthenticatedCredentialTenant,
  setCredentialStoreProvider,
} from '@mastra/code-sdk/agents/credential-resolver';
import type { CredentialTenant } from '@mastra/code-sdk/agents/credential-resolver';
import { EventEmitterPubSub } from '@mastra/core/events';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { PostgresStore } from '@mastra/pg';
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { operationOf } from '../api/http.js';
import { createOperationTools } from '../api/mcp.js';
import { createBoardRegistry } from '../boards/index.js';
import { createProjectSessionsReader } from '../routes/project-sessions.js';
import { buildSourceControlSessionRoutes } from '../routes/source-control-sessions.js';
import {
  registerTenantCredentialResolver,
  resetTenantCredentialResolverForTests,
} from '../routes/tenant-credentials.js';
import { fakeRouteAuth, mountApiRoutes } from '../routes/test-utils.js';
import { resolveFactoryCredentialTenant } from '../session/credential-policy.js';
import { factoryPrincipalId } from '../storage/domains/projects/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { createFactoryApprovalTools } from './approval-tools.js';
import { createSessionApprovalNotifier, createSessionRunEndReporter } from './reports.js';
import { observeSessionRunReports } from './run-watch.js';
import type { FactoryToolScope } from './scope.js';
import { createFactoryWorkItemTools } from './work-item-tools.js';

vi.setConfig({ testTimeout: 60_000 });

const ORG = 'org-1';
const OWNER = 'user-owner';
const REQUESTER = 'user-requester';
const STRANGER = 'user-stranger';
const MODEL = 'gpt-5.4-mini';
const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

let directory: string;
let mock: LLMock;
let resolved: Array<CredentialTenant | undefined>;
let stops: Array<() => Promise<void> | void>;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'factory-approval-answer-'));
  mock = new LLMock({ port: 0 });
  await mock.start();
  vi.stubEnv('OPENAI_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  resolved = [];
  stops = [];
  // Every model call resolves its credentials through here, as a Factory server's do.
  setCredentialStoreProvider(
    tenant => {
      const key = `key-for-${tenant.userId}`;
      return {
        allowEnvironmentFallback: false,
        reload: () => {},
        get: () => ({ type: 'api_key', key }),
        getStoredApiKey: () => key,
        getApiKey: async () => key,
      };
    },
    async requestContext => {
      const tenant = resolveAuthenticatedCredentialTenant(requestContext);
      resolved.push(tenant);
      return tenant;
    },
  );
});

afterEach(async () => {
  resetTenantCredentialResolverForTests();
  for (const stop of stops.splice(0).reverse()) await stop();
  openedSchemas.clear();
  await mock.stop();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const openedSchemas = new Set<string>();

/** Opens the session database; a second call with the same `schemaName` opens it again, as another process would. */
async function sessionStorage(backend: string, schemaName = `approval_answer_${randomUUID().replaceAll('-', '')}`) {
  if (backend === 'libsql') {
    return new LibSQLStore({ id: 'approval-answer', url: `file:${path.join(directory, 'mastra.db')}` });
  }
  const storage = new PostgresStore({ id: 'approval-answer', connectionString: postgresUrl!, schemaName });
  if (openedSchemas.has(schemaName)) {
    stops.push(() => storage.close());
    return storage;
  }
  openedSchemas.add(schemaName);
  // Registered first, so it runs after every controller sharing the schema has stopped.
  stops.push(async () => {
    // The resumed run can still be saving its last messages; Postgres aborts one side, so ask again.
    await vi.waitFor(() => storage.pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`), { timeout: 10_000 });
    await storage.close();
  });
  return storage;
}

/** What the phase session's run stops on, and the tool call that holds it. */
const PARKED = {
  /** The plan tool pauses itself and resumes on the answer. */
  plan: { toolCallId: 'call_plan', toolName: 'submit_plan' },
  /** A board's own tool that may not run until a person agrees. */
  release: { toolCallId: 'call_release', toolName: 'ship_release' },
  /** A question to the person: an answer, not a yes or no. */
  question: { toolCallId: 'call_question', toolName: 'ask_user' },
} as const;

/**
 * A card's phase session, owned by one person, stops on a tool call that waits for approval.
 * The person who asked for the work follows the card from their own session and answers there.
 */
describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])(
  'a tool call waiting for approval, answered from a session following the card (%s)',
  backend => {
    async function parkedPhaseSession(options?: {
      ownedByFactory?: boolean;
      parkedOn?: keyof typeof PARKED;
      /** The person moved the card from their own session, rather than filing it. */
      movedFromOwnSession?: boolean;
      /**
       * Answers go to a second Factory process sharing the database and pubsub, which reopens the
       * session, as during a deploy when the old and new processes both serve requests.
       */
      answeredOnSecondProcess?: boolean;
    }) {
      const parkedOn = options?.parkedOn ?? 'plan';
      const parked = PARKED[parkedOn];
      const settingsPath = path.join(directory, 'settings.json');
      writeFileSync(
        settingsPath,
        JSON.stringify({
          onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
          models: { activeModelPackId: null, modeDefaults: { build: `openai/${MODEL}`, plan: `openai/${MODEL}` } },
        }),
      );
      // Same shape the SDK actually uses: `plansDir` is workspace-relative, so
      // it is read against the session's project path (`cwd` here).
      const plansDir = 'plans';
      mkdirSync(path.join(directory, plansDir), { recursive: true });
      const planPath = path.join(plansDir, 'fix.md');
      writeFileSync(path.join(directory, planPath), '# Fix\n\n1. Do it.\n');
      const toolArguments = {
        plan: { path: planPath },
        release: { version: '1.2.0' },
        question: { question: 'Which branch should this target?' },
      }[parkedOn];
      mock.on(
        { sequenceIndex: 0 },
        { toolCalls: [{ id: parked.toolCallId, name: parked.toolName, arguments: JSON.stringify(toolArguments) }] },
      );
      mock.onMessage(/.*/, { content: 'Carrying on.' });
      const shipped: string[] = [];

      const redisUrl = process.env.FACTORY_TEST_REDIS_URL;
      const redisKeyPrefix = `approval-answer:${randomUUID()}`;
      const openPubsub = () => {
        if (!(backend === 'postgres' && redisUrl)) return new EventEmitterPubSub();
        const redis = new RedisStreamsPubSub({ url: redisUrl, keyPrefix: redisKeyPrefix });
        stops.push(() => redis.close());
        return redis;
      };
      const pubsub = openPubsub();
      if (pubsub instanceof RedisStreamsPubSub) vi.stubEnv('MASTRACODE_EXPERIMENTAL_AGENT', 'evented');
      const schemaName = `approval_answer_${randomUUID().replaceAll('-', '')}`;

      /** One Factory process's Mastra Code. */
      const boot = async (
        processPubsub: EventEmitterPubSub | RedisStreamsPubSub,
        { asksFirst }: { asksFirst: boolean },
      ) => {
        const booted = await createMastraCode({
          cwd: directory,
          homeDir: directory,
          configDir: '.mastracode-test',
          settingsPath,
          storage: await sessionStorage(backend, schemaName),
          storageBackend: backend === 'libsql' ? 'libsql' : 'pg',
          pubsub: processPubsub,
          disableMcp: true,
          disableHooks: true,
          disableEnvFile: true,
          disablePlugins: true,
          disableGithubSignals: true,
          createInitialThread: false,
          plansDir,
          // Tools run unasked by default; this session asks a person first, as a gated Factory tool does.
          ...(parkedOn === 'release' && asksFirst ? { initialState: { yolo: false } } : {}),
          extraTools: {
            ship_release: createTool({
              id: 'ship_release',
              description: 'Ship a release. A person approves each one.',
              inputSchema: z.object({ version: z.string() }),
              requireApproval: true,
              execute: async ({ version }) => {
                shipped.push(version);
                return { shipped: version };
              },
            }),
          },
        });
        stops.push(() => booted.controller.shutdown?.());
        return booted;
      };
      const code = await boot(pubsub, { asksFirst: true });

      const seeded = await createFactoryStorageForTests();
      const sourceControl = seeded.sourceControl.forIntegration('github');
      const project = await seeded.projects.create({ orgId: ORG, userId: OWNER, input: { name: 'Mastra' } });
      const installation = await sourceControl.installations.upsert({
        orgId: ORG,
        connectedByUserId: OWNER,
        externalId: '123',
      });
      const repository = await sourceControl.repositories.upsert({
        orgId: ORG,
        input: { installationId: installation.id, externalId: '456', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
      });
      const connection = await sourceControl.connections.create({
        orgId: ORG,
        factoryProjectId: project.id,
        installationId: installation.id,
        createdByUserId: OWNER,
      });
      const link = await sourceControl.projectRepositories.link({
        orgId: ORG,
        connectionId: connection.id,
        repositoryId: repository.id,
      });
      // A phase nobody started is the Factory's own; one a person started is theirs.
      const owner = options?.ownedByFactory ? factoryPrincipalId(project.id) : OWNER;
      if (options?.ownedByFactory) {
        // The Factory server's own wiring: who pays is read from the session row, and keys from storage.
        await seeded.credentials.setCredential({ orgId: ORG }, 'openai', { type: 'api_key', key: 'sk-organization' });
        registerTenantCredentialResolver(seeded.credentials, new Set(), async requestContext => {
          const tenant = await resolveFactoryCredentialTenant(requestContext, {
            projects: seeded.projects,
            sourceControl: { getBySessionId: sessionId => sourceControl.sessions.getBySessionId(sessionId) },
            workItems: seeded.workItems,
          });
          resolved.push(tenant);
          return tenant;
        });
      }
      const phase = await sourceControl.sessions.create({
        sessionId: randomUUID(),
        projectRepositoryId: link.id,
        factoryProjectId: project.id,
        orgId: ORG,
        userId: owner,
        branch: 'factory/issue-49',
        baseBranch: 'main',
        visibility: 'org',
      });
      const { item } = await seeded.workItems.prepareRunStart({
        orgId: ORG,
        userId: owner,
        factoryProjectId: project.id,
        workItem: {
          input: {
            board: 'work',
            externalSource: { integrationId: 'github', type: 'issue', externalId: '49' },
            title: 'Broken login',
            stages: ['plan'],
            sessions: {},
            metadata: {},
          },
        },
        role: 'plan',
        session: { sessionId: phase.sessionId, branch: phase.branch, threadId: phase.sessionId },
        resourceId: phase.sessionId,
        kickoffKey: 'kickoff-1',
        kickoffMessage: null,
      });
      const requesterSessionId = randomUUID();
      await sourceControl.sessions.create({
        sessionId: requesterSessionId,
        projectRepositoryId: link.id,
        factoryProjectId: project.id,
        orgId: ORG,
        userId: REQUESTER,
        branch: `user/session-${requesterSessionId}`,
        baseBranch: 'main',
        visibility: 'org',
      });
      const scope: FactoryToolScope = {
        orgId: ORG,
        factoryProjectId: project.id,
        userId: REQUESTER,
        sessionId: requesterSessionId,
        resourceId: requesterSessionId,
        threadId: requesterSessionId,
        kind: 'user',
        interactive: true,
      };
      if (options?.movedFromOwnSession) {
        // The person's session moves the card with the tool its agent has. The board's rules are
        // not under test here, so the move is accepted as asked.
        const workItemTools = createFactoryWorkItemTools(scope, {
          workItems: seeded.workItems,
          boards: createBoardRegistry(),
          boardEngine: {
            requestMove: async request => ({
              status: 'accepted',
              transitionId: randomUUID(),
              itemId: request.workItemId,
              revision: request.expectedRevision + 1,
              stage: request.stage,
              decisions: [],
            }),
          },
          auditRecorder: { record: async () => null },
          sessions: { getSourceControlBySessionId: async () => sourceControl },
        } as never) as unknown as Record<string, { execute: (input: unknown, context: unknown) => Promise<unknown> }>;
        await workItemTools.factory_transition_work_item!.execute({ workItem: item.id, stage: 'plan' }, {});
      } else {
        await seeded.workItems.subscribeToWorkItem({
          orgId: ORG,
          factoryProjectId: project.id,
          workItemId: item.id,
          sessionId: requesterSessionId,
          threadId: requesterSessionId,
          resourceId: requesterSessionId,
          userId: REQUESTER,
          reason: 'created',
        });
      }

      const ownerContext = () => new RequestContext([['user', { workosId: owner, organizationId: ORG }]]);
      const session = await code.controller.createSession({
        id: phase.sessionId,
        resourceId: phase.sessionId,
        threadId: phase.sessionId,
        ownerId: owner,
        requestContext: ownerContext(),
      });
      const errors: string[] = [];
      session.subscribe(event => {
        if (event.type === 'error') errors.push(event.error.message);
      });
      // What the Factory server tells the sessions following the card about this session's runs.
      const signals: Array<{ sessionId: string; kind: string; priority?: string; summary: string }> = [];
      const reports = {
        sessions: { getBySessionId: (sessionId: string) => sourceControl.sessions.getBySessionId(sessionId) },
        workItems: seeded.workItems,
        reporting: async () => ({
          notifications: { listNotifications: async () => [] },
          deliver: async (
            target: { sessionId: string },
            notification: { kind: string; priority?: string; summary: string },
          ) => {
            signals.push({
              sessionId: target.sessionId,
              kind: notification.kind,
              priority: notification.priority,
              summary: notification.summary,
            });
            return { status: 'delivered' };
          },
        }),
      } as never;
      const reportRunEnd = createSessionRunEndReporter(reports);
      const notifyApproval = createSessionApprovalNotifier(reports);
      stops.push(
        observeSessionRunReports(
          session,
          (outcome, since) => reportRunEnd({ sessionId: phase.sessionId, threadId: phase.sessionId, outcome, since }),
          {
            onApprovalRequested: request =>
              notifyApproval({ sessionId: phase.sessionId, threadId: phase.sessionId, ...request }),
          },
        ),
      );
      if (parkedOn === 'plan') await session.mode.switch({ modeId: 'plan' });
      void session.sendMessage({ content: 'Plan the fix.', requestContext: ownerContext() }).catch(() => {});
      /** The tool a session's run is stopped on, however it stopped. */
      const waitingOnIn = (live: typeof session) =>
        live.suspensions.resolve({ toolCallId: parked.toolCallId })?.toolName ??
        live.approval.list().find(gate => gate.toolCallId === parked.toolCallId)?.toolName;
      const waitingOn = () => waitingOnIn(session);
      await vi.waitFor(
        () => {
          expect(errors).toEqual([]);
          expect(waitingOn()).toBe(parked.toolName);
        },
        { timeout: 30_000 },
      );
      expect(errors).toEqual([]);

      // Redis carries events between real processes; the in-process bus is shared as one would be.
      // The second process keeps the host's defaults, so it runs tools unasked.
      const answering = options?.answeredOnSecondProcess
        ? await boot(pubsub instanceof RedisStreamsPubSub ? openPubsub() : pubsub, { asksFirst: false })
        : code;
      let reopened: typeof session | undefined;
      if (answering !== code) {
        reopened = await answering.controller.createSession({
          id: phase.sessionId,
          resourceId: phase.sessionId,
          threadId: phase.sessionId,
          ownerId: owner,
          requestContext: ownerContext(),
        });
        // A person answers from the card the reopened session shows.
        await vi.waitFor(() => expect(waitingOnIn(reopened!)).toBe(parked.toolName), { timeout: 30_000 });
      }

      const audit: Array<{ actorId: string }> = [];
      const profileLookups: string[] = [];
      const tools = createFactoryApprovalTools(scope, {
        sessions: sourceControl.sessions,
        workItems: seeded.workItems,
        auditRecorder: { record: (event: { actorId: string }) => audit.push(event) } as never,
        messaging: async () => ({ controller: answering.controller }) as never,
      });
      const answer = (decision: 'approve' | 'decline') =>
        (
          tools.factory_answer_approval as unknown as {
            execute: (input: unknown, context: unknown) => Promise<unknown>;
          }
        ).execute({ sessionId: phase.sessionId, toolCallId: parked.toolCallId, decision }, {});
      const users = {
        getUser: async (userId: string) => {
          profileLookups.push(userId);
          return { id: userId, name: `Person ${userId}` };
        },
      } as never;
      const sessionRoutes = () =>
        buildSourceControlSessionRoutes({
          auth: fakeRouteAuth({ isOrganizationAdmin: async () => false }),
          sourceControls: [sourceControl],
          projects: seeded.projects,
          memorySettings: seeded.memorySettings,
          users,
          projectSessions: createProjectSessionsReader({
            sourceControls: [sourceControl],
            users,
            workItems: seeded.workItems,
          }),
          controller: answering.controller as never,
          audit: { record: (event: { actorId: string }) => audit.push(event) } as never,
          workItems: seeded.workItems,
        });
      /** The web app, signed in as `viewer`. */
      const web = (viewer: string) => {
        const app = new Hono();
        app.use('*', async (context, next) => {
          context.set('factoryAuthUser' as never, { workosId: viewer, organizationId: ORG } as never);
          await next();
        });
        mountApiRoutes(app as never, sessionRoutes());
        return app;
      };
      const answerOnWeb = (viewer: string, decision: 'approve' | 'decline', toolCallId?: string) =>
        web(viewer).request(`/web/user-sessions/${phase.sessionId}/parked-approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision, ...(toolCallId ? { toolCallId } : {}) }),
        });
      /** The same route as a tool on the Factory MCP server, called as `viewer`. */
      const answerOverMcp = (viewer: string, decision: 'approve' | 'decline', toolCallId?: string) => {
        const tools = createOperationTools({
          operations: sessionRoutes().flatMap(route => operationOf(route) ?? []),
          access: 'write',
          admin: false,
          context: () => ({
            tenant: { orgId: ORG, userId: viewer },
            authEnabled: true,
            surface: 'mcp',
            isAdmin: async () => false,
            audit: async () => {},
            origin: () => ({ actorProfile: { name: `Person ${viewer}` }, context: {} }),
          }),
        });
        return tools.factory_session_approval_answer!.execute!(
          { sessionId: phase.sessionId, body: { decision, ...(toolCallId ? { toolCallId } : {}) } },
          {} as never,
        );
      };
      return {
        answer,
        answerOnWeb,
        answerOverMcp,
        reopened,
        web,
        errors,
        audit,
        session,
        project,
        item,
        requesterSessionId,
        signals,
        phase,
        owner,
        profileLookups,
        waitingOn,
        shipped,
        sourceControl,
        workItems: seeded.workItems,
      };
    }

    // Technical: the resumed run takes the request context the answer hands it. It must name
    // the phase session's owner, so the run keeps one identity from kickoff to finish and never
    // runs with no user ("the request has no authenticated user" on a Factory server).
    it.each(backend === 'postgres' ? ['configured engine', 'evented opt-in'] : ['configured engine'])(
      "carries on as the phase session's owner, and records who approved (%s)",
      async engine => {
        if (engine === 'evented opt-in') vi.stubEnv('MASTRACODE_EXPERIMENTAL_AGENT', 'evented');
        const { answer, errors, audit } = await parkedPhaseSession();
        const requestsBefore = mock.getRequests().length;
        resolved = [];

        await answer('approve');

        await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
        expect(errors).toEqual([]);
        expect(resolved.length).toBeGreaterThan(0);
        expect([...new Set(resolved.map(tenant => tenant?.userId))]).toEqual([OWNER]);
        expect(audit.map(event => event.actorId)).toEqual([REQUESTER]);
      },
    );

    it('lets the person who asked approve the plan on the web, and the run carries on as its owner', async () => {
      const { answerOnWeb, errors, audit } = await parkedPhaseSession();
      const requestsBefore = mock.getRequests().length;
      resolved = [];

      const response = await answerOnWeb(REQUESTER, 'approve');

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
      expect(errors).toEqual([]);
      expect([...new Set(resolved.map(tenant => tenant?.userId))]).toEqual([OWNER]);
      expect(audit.map(event => event.actorId)).toEqual([REQUESTER]);
    });

    // A card a webhook filed runs as the Factory. The person following it approves the plan; the
    // run must carry on as the Factory in the organization's credential scope, never as the approver.
    it.each(['tool', 'web'] as const)(
      "carries on as the Factory, on the organization's credentials, when a follower approves its plan (%s)",
      async surface => {
        const { answer, answerOnWeb, errors, audit, owner } = await parkedPhaseSession({ ownedByFactory: true });
        const requestsBefore = mock.getRequests().length;
        resolved = [];

        if (surface === 'tool') await answer('approve');
        else expect((await answerOnWeb(REQUESTER, 'approve')).status).toBe(200);

        await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
        expect(errors).toEqual([]);
        expect([...new Set(resolved.map(tenant => `${tenant?.userId} ${tenant?.credentialScope}`))]).toEqual([
          `${owner} factory`,
        ]);
        expect(audit.map(event => event.actorId)).toEqual([REQUESTER]);
      },
    );

    // A person moves a card from their own session. The phase that starts is the Factory's, but the
    // person's session is where it reports to: it hears the plan is waiting, and answers it there.
    it("tells the session that moved the card when the Factory's phase session waits on its plan, and resumes on its answer", async () => {
      const { answer, errors, audit, owner, signals, phase, requesterSessionId } = await parkedPhaseSession({
        ownedByFactory: true,
        movedFromOwnSession: true,
      });

      await vi.waitFor(() =>
        expect(signals).toEqual([
          {
            sessionId: requesterSessionId,
            kind: 'blocked',
            priority: 'urgent',
            summary: `The plan session for "Broken login" is waiting on submit_plan and needs an answer. Approve or decline it with factory_answer_approval (sessionId "${phase.sessionId}", toolCallId "call_plan").`,
          },
        ]),
      );
      const requestsBefore = mock.getRequests().length;
      resolved = [];

      await answer('approve');

      await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
      expect(errors).toEqual([]);
      expect([...new Set(resolved.map(tenant => `${tenant?.userId} ${tenant?.credentialScope}`))]).toEqual([
        `${owner} factory`,
      ]);
      expect(audit.map(event => event.actorId)).toEqual([REQUESTER]);
    });

    it("tells a following session when a tool in the Factory's phase session waits for a person to allow it", async () => {
      const { signals, phase, project, requesterSessionId, workItems } = await parkedPhaseSession({
        ownedByFactory: true,
        movedFromOwnSession: true,
        parkedOn: 'release',
      });

      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]).toMatchObject({ sessionId: requesterSessionId, kind: 'approval', priority: 'urgent' });
      expect(signals[0]!.summary).toContain(
        `Answer it with factory_answer_approval (sessionId "${phase.sessionId}", toolCallId "call_release")`,
      );
      // The notice goes straight to the following session. Nothing waits on the
      // run queue, so it arrives even while automated runs hold every slot.
      expect(await workItems.listDeferredDecisions(ORG, project.id)).toEqual([]);
    });

    it('names the Factory as the owner of its own session, without looking it up as a person', async () => {
      const { web, project, phase, owner, profileLookups } = await parkedPhaseSession({ ownedByFactory: true });

      const response = await web(REQUESTER).request(`/web/factory/projects/${project.id}/sessions`);

      expect(response.status).toBe(200);
      const { sessions } = (await response.json()) as {
        sessions: Array<{ sessionId: string; userId: string; owner?: { id: string; name: string } }>;
      };
      expect(sessions.find(row => row.sessionId === phase.sessionId)).toMatchObject({
        userId: owner,
        owner: { id: owner, name: 'Factory' },
      });
      expect(profileLookups).toEqual([REQUESTER]);
    });

    it('refuses a teammate who neither owns the session nor follows its card, and leaves the plan waiting', async () => {
      const { answerOnWeb, waitingOn, audit } = await parkedPhaseSession();
      const requestsBefore = mock.getRequests().length;

      const response = await answerOnWeb(STRANGER, 'approve');

      expect(response.status).toBe(403);
      expect(waitingOn()).toBe('submit_plan');
      expect(mock.getRequests().length).toBe(requestsBefore);
      expect(audit).toEqual([]);
    });

    // Approval belongs to the tool, not to plans: a board's own tool that waits for a person is
    // answered the same way, from the same places, and the run carries on as its owner.
    it.each(['tool', 'web'] as const)(
      'lets the person who asked approve a tool call that is not a plan, and the run carries on as its owner (%s)',
      async surface => {
        const { answer, answerOnWeb, errors, audit, shipped } = await parkedPhaseSession({ parkedOn: 'release' });
        const requestsBefore = mock.getRequests().length;
        resolved = [];

        if (surface === 'tool') {
          await answer('approve');
        } else {
          const response = await answerOnWeb(REQUESTER, 'approve');
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ answered: 'approve', ...PARKED.release });
        }

        await vi.waitFor(() => expect(shipped).toEqual(['1.2.0']), { timeout: 30_000 });
        await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
        expect(errors).toEqual([]);
        expect([...new Set(resolved.map(tenant => tenant?.userId))]).toEqual([OWNER]);
        expect(audit.map(event => event.actorId)).toEqual([REQUESTER]);
      },
    );

    // During a deploy the old and new processes serve requests together, so an answer can reach
    // the process that did not park the call. That process, running tools unasked by default,
    // approved the replayed call itself, failed, and left nothing waiting: the person's answer was
    // refused with "Nothing is waiting". (COR-1692) Only Redis carries a run between processes,
    // so the in-process bus has no second process to model.
    describe.skipIf(backend !== 'postgres' || !process.env.FACTORY_TEST_REDIS_URL).each(['tool', 'web'] as const)(
      'answered on a second process (%s)',
      surface => {
        const answerFrom = async (
          fixture: Awaited<ReturnType<typeof parkedPhaseSession>>,
          decision: 'approve' | 'decline',
          toolCallId: string,
        ) => {
          if (surface === 'tool') return void (await fixture.answer(decision));
          const response = await fixture.answerOnWeb(REQUESTER, decision, toolCallId);
          expect(await response.json()).toMatchObject({ answered: decision, toolCallId });
          expect(response.status).toBe(200);
        };

        it('runs a tool waiting for a person to allow it, once, and carries on as its owner', async () => {
          const fixture = await parkedPhaseSession({ parkedOn: 'release', answeredOnSecondProcess: true });
          const requestsBefore = mock.getRequests().length;
          resolved = [];

          await answerFrom(fixture, 'approve', PARKED.release.toolCallId);

          await vi.waitFor(() => expect(fixture.shipped).toEqual(['1.2.0']), { timeout: 30_000 });
          await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), {
            timeout: 30_000,
          });
          await new Promise(resolve => setTimeout(resolve, 500));
          expect(fixture.shipped).toEqual(['1.2.0']);
          expect(fixture.errors).toEqual([]);
          expect([...new Set(resolved.map(tenant => tenant?.userId))]).toEqual([OWNER]);
          expect(fixture.audit.map(event => event.actorId)).toEqual([REQUESTER]);
        });

        it('declines a tool waiting for a person to allow it, so it never runs', async () => {
          const fixture = await parkedPhaseSession({ parkedOn: 'release', answeredOnSecondProcess: true });
          const requestsBefore = mock.getRequests().length;

          await answerFrom(fixture, 'decline', PARKED.release.toolCallId);

          await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), {
            timeout: 30_000,
          });
          expect(fixture.shipped).toEqual([]);
          expect(fixture.errors).toEqual([]);
        });

        it('resumes a plan on its answer', async () => {
          const fixture = await parkedPhaseSession({ answeredOnSecondProcess: true });
          const requestsBefore = mock.getRequests().length;

          await answerFrom(fixture, 'approve', PARKED.plan.toolCallId);

          await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), {
            timeout: 30_000,
          });
          expect(fixture.errors).toEqual([]);
          // The plan carries on once, in Build, and the thread remembers Build for whoever opens it next.
          const threadId = fixture.phase.sessionId;
          await vi.waitFor(
            async () =>
              expect(
                (await fixture.reopened!.thread.listMessages({ threadId })).filter(
                  message => message.role === 'assistant' && JSON.stringify(message.content).includes('Carrying on.'),
                ),
              ).toHaveLength(1),
            { timeout: 30_000 },
          );
          // The thread title can be generated in this window; only the turn itself counts.
          const turns = mock
            .getRequests()
            .slice(requestsBefore)
            .filter(request => !JSON.stringify(request.body).includes('generate a short title'));
          expect(turns).toHaveLength(1);
          expect(fixture.reopened!.mode.get()).toBe('build');
          expect(await fixture.reopened!.thread.getSettingOn({ threadId, key: 'currentModeId' })).toBe('build');
        });
      },
    );

    it('resumes a plan once when two followers answer it at the same moment, and tells the other it was answered', async () => {
      const { answerOnWeb, errors, audit, waitingOn } = await parkedPhaseSession();

      const responses = await Promise.all([answerOnWeb(REQUESTER, 'approve'), answerOnWeb(OWNER, 'approve')]);

      expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
      const refused = responses.find(response => response.status === 409)!;
      expect(await refused.json()).toEqual({ error: 'That call was already answered: someone else got there first.' });
      expect(audit).toHaveLength(1);
      expect(waitingOn()).toBeUndefined();
      expect(errors).toEqual([]);
    });

    // The board lets the Factory answer its own plan. A person answers the same plan at the same
    // moment: one continuation drives the run, and neither answer is reported as a failure (#30462).
    it('resumes the plan once when the Factory answers its own plan while a person answers it', async () => {
      const { answer, session, errors, signals, waitingOn, owner } = await parkedPhaseSession({
        ownedByFactory: true,
        movedFromOwnSession: true,
      });
      const ends: Array<{ reason?: string }> = [];
      session.subscribe(event => {
        if (event.type === 'agent_end') ends.push(event);
      });
      // How many times a continuation actually drove the parked call.
      const resumes = vi.spyOn(session, 'resumeToolCall');

      // The person's answer, and the answer the dispatcher sends for a plan it may approve.
      const [personAnswer, dispatcherAnswer] = await Promise.allSettled([
        answer('approve'),
        session.respondToToolSuspension({
          toolCallId: PARKED.plan.toolCallId,
          resumeData: { action: 'approved' },
          requestContext: new RequestContext([['user', { workosId: owner, organizationId: ORG }]]),
        }),
      ]);

      expect(personAnswer.status).toBe('fulfilled');
      expect(dispatcherAnswer.status).toBe('fulfilled');
      await vi.waitFor(() => expect(waitingOn()).toBeUndefined(), { timeout: 30_000 });
      await vi.waitFor(() => expect(signals.filter(signal => signal.kind === 'done')).toHaveLength(1), {
        timeout: 30_000,
      });
      expect(resumes).toHaveBeenCalledTimes(1);
      expect(ends.map(end => end.reason)).toEqual(['complete']);
      expect(errors).toEqual([]);
      expect(signals.map(signal => signal.kind)).toEqual(['blocked', 'done']);
    });

    it('declines a tool call that is not a plan from the web, so the tool never runs', async () => {
      const { answerOnWeb, errors, shipped, waitingOn } = await parkedPhaseSession({ parkedOn: 'release' });
      const requestsBefore = mock.getRequests().length;

      const response = await answerOnWeb(REQUESTER, 'decline', PARKED.release.toolCallId);

      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
      expect(waitingOn()).toBeUndefined();
      expect(shipped).toEqual([]);
      expect(errors).toEqual([]);
    });

    it('records an answer given over MCP as an MCP answer, not a click on the card', async () => {
      const { answerOnWeb, answerOverMcp, audit, errors, waitingOn } = await parkedPhaseSession();
      const requestsBefore = mock.getRequests().length;

      await answerOverMcp(REQUESTER, 'decline');

      await vi.waitFor(() => expect(mock.getRequests().length).toBeGreaterThan(requestsBefore), { timeout: 30_000 });
      expect(waitingOn()).toBeUndefined();
      expect(errors).toEqual([]);
      expect(audit).toEqual([
        expect.objectContaining({
          actorId: REQUESTER,
          actorType: 'human',
          actorProfile: { name: `Person ${REQUESTER}` },
          action: 'factory.run.dismissed',
          metadata: expect.objectContaining({ decision: 'decline', cause: 'mcp' }),
        }),
      ]);
      // The agent is told where the decline came from, not that someone clicked the card.
      const resumed = JSON.stringify(mock.getRequests().slice(requestsBefore));
      expect(resumed).toContain('Declined over MCP.');
      expect(resumed).not.toContain('Declined from the card.');
      expect((await answerOnWeb(REQUESTER, 'approve')).status).toBe(409);
    });

    it('leaves a question for the person to answer in the session, rather than approving it', async () => {
      const { answerOnWeb, waitingOn, audit } = await parkedPhaseSession({ parkedOn: 'question' });
      const requestsBefore = mock.getRequests().length;

      const response = await answerOnWeb(REQUESTER, 'approve');

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: 'This session is not waiting on an approval. Open it to see what it needs.',
      });
      expect(waitingOn()).toBe('ask_user');
      expect(mock.getRequests().length).toBe(requestsBefore);
      expect(audit).toEqual([]);
    });

    // A follow belongs to the session that made it. Once that session is handed to someone else,
    // the new owner is the one who asked, and the previous owner no longer answers through it.
    it('follows the session to its new owner when the following session is handed over', async () => {
      const { answerOnWeb, waitingOn, sourceControl, requesterSessionId } = await parkedPhaseSession();
      await sourceControl.sessions.transferOwner({
        sessionId: requesterSessionId,
        expectedUserId: REQUESTER,
        toUserId: STRANGER,
      });

      expect((await answerOnWeb(REQUESTER, 'approve')).status).toBe(403);
      expect(waitingOn()).toBe('submit_plan');

      expect((await answerOnWeb(STRANGER, 'approve')).status).toBe(200);
    });

    it("tells the web app which cards each session follows, so it can list a card's sessions under it", async () => {
      const { web, project, item, requesterSessionId, phase } = await parkedPhaseSession();

      const response = await web(REQUESTER).request(`/web/factory/projects/${project.id}/sessions`);

      expect(response.status).toBe(200);
      const { sessions } = (await response.json()) as {
        sessions: Array<{ sessionId: string; followedWorkItemIds: string[] }>;
      };
      const followed = Object.fromEntries(sessions.map(row => [row.sessionId, row.followedWorkItemIds]));
      expect(followed).toEqual({ [requesterSessionId]: [item.id], [phase.sessionId]: [] });
    });
  },
);
