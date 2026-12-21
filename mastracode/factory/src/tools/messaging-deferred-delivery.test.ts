import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LLMock } from '@copilotkit/aimock';
import { createMastraCode } from '@mastra/code-sdk';
import {
  resolveAuthenticatedCredentialTenant,
  setCredentialStoreProvider,
} from '@mastra/code-sdk/agents/credential-resolver';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { dispatchDueNotifications } from '@mastra/core/notifications';
import { RequestContext } from '@mastra/core/request-context';
import { createHonoServer } from '@mastra/deployer/server';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSessionAsRowOwner } from '../integrations/subscription-session.js';
import { createReservedNotificationSourceGuard } from '../routes/session-access.js';
import { createSourceControlSessionLookup } from '../session/factory-session.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { SIGNAL_RATE_LIMIT, SIGNAL_RATE_WINDOW_MS, createFactoryMessagingTools } from './messaging-tools.js';
import type { FactoryToolScope } from './scope.js';

vi.setConfig({ testTimeout: 60_000 });

const ORG = 'org-1';
const SENDER = 'session-sender';
const TARGET = 'session-target';
const TARGET_OWNER = 'user-target';
const MODEL = 'gpt-5.4-mini';

let directory: string;
let mock: LLMock;
let stops: Array<() => Promise<void> | void>;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'factory-deferred-messages-'));
  mock = new LLMock({ port: 0 });
  mock.onMessage(/.*/, { content: 'Read it.' });
  await mock.start();
  vi.stubEnv('OPENAI_BASE_URL', `${mock.url.replace(/\/+$/, '')}/v1`);
  vi.stubEnv('OPENAI_API_KEY', 'process-env-key-must-not-be-used');
  vi.stubEnv('MASTRA_APP_DATA_DIR', path.join(directory, 'app-data'));
  // The prompt loads global agent instructions from the real home folder whatever `homeDir` says.
  // A large one pushes the request past aimock's 64 KB log cap, which hides the body the test reads.
  vi.stubEnv('HOME', directory);
  vi.stubEnv('USERPROFILE', directory);
  vi.stubEnv('MASTRACODE_DISABLE_UNIX_SOCKET_PUBSUB', '1');
  vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
  stops = [];
  setCredentialStoreProvider(
    tenant => ({
      allowEnvironmentFallback: false,
      reload: () => {},
      get: () => ({ type: 'api_key', key: `key-for-${tenant.userId}` }),
      getStoredApiKey: () => `key-for-${tenant.userId}`,
      getApiKey: async () => `key-for-${tenant.userId}`,
    }),
    async requestContext => resolveAuthenticatedCredentialTenant(requestContext),
  );
});

afterEach(async () => {
  setCredentialStoreProvider(undefined);
  for (const stop of stops.splice(0).reverse()) await stop();
  await mock.stop();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function seedSessions() {
  const seed = await createFactoryStorageForTests();
  const sourceControl = seed.sourceControl.forIntegration('github');
  const project = await seed.projects.create({ orgId: ORG, userId: TARGET_OWNER, input: { name: 'Mastra' } });
  const installation = await sourceControl.installations.upsert({
    orgId: ORG,
    connectedByUserId: TARGET_OWNER,
    externalId: '1',
  });
  const repository = await sourceControl.repositories.upsert({
    orgId: ORG,
    input: { installationId: installation.id, externalId: '2', slug: 'mastra-ai/mastra', defaultBranch: 'main' },
  });
  const connection = await sourceControl.connections.create({
    orgId: ORG,
    factoryProjectId: project.id,
    installationId: installation.id,
    createdByUserId: TARGET_OWNER,
  });
  const link = await sourceControl.projectRepositories.link({
    orgId: ORG,
    connectionId: connection.id,
    repositoryId: repository.id,
  });
  for (const [sessionId, userId] of [
    [SENDER, 'user-sender'],
    [TARGET, TARGET_OWNER],
  ]) {
    await sourceControl.sessions.create({
      sessionId: sessionId!,
      projectRepositoryId: link.id,
      factoryProjectId: project.id,
      orgId: ORG,
      userId: userId!,
      branch: `user/session-${sessionId}`,
      baseBranch: 'main',
      visibility: 'org',
    });
  }
  return { seed, project, sessions: createSourceControlSessionLookup([sourceControl]) };
}

/** One Factory server process over the shared database, waking sessions as their row's owner as Factory does. */
async function startInstance(sessions: Awaited<ReturnType<typeof seedSessions>>['sessions']) {
  const settingsPath = path.join(directory, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      onboarding: { skippedAt: '2026-01-01T00:00:00.000Z', version: 1 },
      models: { activeModelPackId: null, modeDefaults: { build: `openai/${MODEL}`, plan: `openai/${MODEL}` } },
    }),
  );
  let controller: Awaited<ReturnType<typeof createMastraCode>>['controller'] | undefined;
  const ownerOf = async (sessionId: string) => {
    const row = await sessions.getBySessionId(sessionId);
    if (!row?.factoryProjectId) throw new Error(`no row for ${sessionId}`);
    return row;
  };
  const storage = new LibSQLStore({ id: 'deferred-messages', url: `file:${path.join(directory, 'mastra.db')}` });
  // Stops run in reverse, and callers add the instance's shutdown after this: the store closes last.
  stops.push(() => storage.close());
  const code = await createMastraCode({
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage,
    storageBackend: 'libsql',
    pubsub: new EventEmitterPubSub(),
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
    disableGithubSignals: true,
    createInitialThread: false,
    prepareWakeRequestContext: async ({ requestContext, resourceId }) => {
      const row = await ownerOf(resourceId);
      requestContext.set('user', { workosId: row.userId, organizationId: row.orgId });
    },
    resumeWakeSession: async ({ resourceId, threadId }) => {
      const row = await ownerOf(resourceId);
      await createSessionAsRowOwner(controller!, {
        sessionId: resourceId,
        ownerResourceId: resourceId,
        row,
        tags: { factoryProjectId: row.factoryProjectId! },
        threadId,
      });
    },
  });
  controller = code.controller;
  return code;
}

/** `factory_signal_session` as the sender's session runs it, on `code`'s controller and notification store. */
function senderSignal({
  seed,
  project,
  sessions,
  code,
}: Awaited<ReturnType<typeof seedSessions>> & { code: Awaited<ReturnType<typeof startInstance>> }) {
  const scope: FactoryToolScope = {
    orgId: ORG,
    factoryProjectId: project.id,
    userId: 'user-sender',
    sessionId: SENDER,
    resourceId: SENDER,
    threadId: SENDER,
    kind: 'user',
    interactive: true,
  };
  const tools = createFactoryMessagingTools(scope, {
    sessions,
    workItems: seed.workItems,
    auditRecorder: { record: async () => null } as never,
    messaging: async () => {
      const notifications = (await code.controller.getMastra()!.getStorage()!.getStore('notifications'))!;
      return { controller: code.controller, notifications, agent: code.codeAgent };
    },
  }) as unknown as Record<
    string,
    {
      execute: (
        input: unknown,
        context: unknown,
      ) => Promise<{ delivered: string; deliverAt?: string; notificationId?: string }>;
    }
  >;
  return (message: string, priority: 'low' | 'medium' = 'medium') =>
    tools.factory_signal_session!.execute({ sessionId: TARGET, message, priority }, {});
}

/**
 * The sender has used its cap on the target's thread over the last few
 * minutes. A first server accepts `messages` past the cap while the target is
 * not loaded, and shuts down. Returns a second server over the same database
 * and a dispatch pass for the target's resource, run once every message is due.
 */
async function acceptPastTheCapThenRestart(messages: Array<{ text: string; priority: 'low' | 'medium' }>) {
  const { seed, project, sessions } = await seedSessions();
  const first = await startInstance(sessions);
  let firstStopped = false;
  const stopFirst = async () => {
    if (firstStopped) return;
    firstStopped = true;
    await first.controller.shutdown?.();
  };
  stops.push(stopFirst);
  const target = await first.controller.createSession({
    id: TARGET,
    resourceId: TARGET,
    ownerId: TARGET_OWNER,
    requestContext: new RequestContext([['user', { workosId: TARGET_OWNER, organizationId: ORG }]]),
  });
  const threadId = target.thread.getId()!;
  await first.controller.deleteSession({ sessionId: TARGET });

  const notifications = (await first.controller.getMastra()!.getStorage()!.getStore('notifications'))!;
  const capStart = Date.now() - 9 * 60_000;
  for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) {
    const record = await notifications.createNotification({
      agentId: first.codeAgent.id,
      resourceId: TARGET,
      threadId,
      source: 'factory-session',
      kind: 'message',
      priority: 'medium',
      summary: `earlier ${i}`,
      sourceId: SENDER,
      attributes: { 'from-session': SENDER },
      metadata: { factoryRateSlot: new Date(capStart + i * 30_000).toISOString() },
    });
    await notifications.updateNotification({ id: record.id, threadId, status: 'delivered' });
  }

  const signal = senderSignal({ seed, project, sessions, code: first });
  const queued = [];
  for (const { text, priority } of messages) queued.push(await signal(text, priority));
  const dueTimes = queued.map(result => Date.parse(result.deliverAt!));
  // Nothing woke the target to hold them.
  expect(await first.controller.getSession(TARGET)).toBeUndefined();
  await stopFirst();

  const second = await startInstance(sessions);
  stops.push(() => second.controller.shutdown?.());
  const store = (await second.controller.getMastra()!.getStorage()!.getStore('notifications'))!;
  const pass = () =>
    dispatchDueNotifications({
      mastra: second.controller.getMastra()!,
      storage: store,
      resourceId: TARGET,
      now: new Date(Math.max(...dueTimes) + 1_000),
    });
  return { queued, dueTimes, capStart, threadId, second, pass };
}

describe('session messages past the rate cap', () => {
  it('are delivered once, in the order they were sent, by another server after the one that accepted them is gone', async () => {
    const { queued, dueTimes, capStart, pass } = await acceptPastTheCapThenRestart([
      { text: 'first past the cap', priority: 'medium' },
      { text: 'second past the cap', priority: 'medium' },
    ]);
    expect(queued).toMatchObject([{ delivered: 'queued' }, { delivered: 'queued' }]);
    expect(dueTimes).toEqual([capStart + SIGNAL_RATE_WINDOW_MS, capStart + 30_000 + SIGNAL_RATE_WINDOW_MS]);

    const delivered = await pass();

    expect(delivered.failed.map(failure => failure.error)).toEqual([]);
    expect(delivered.delivered.map(record => record.summary)).toEqual(['first past the cap', 'second past the cap']);
    await vi.waitFor(
      () => expect(JSON.stringify(mock.getRequests().map(request => request.body))).toContain('second past the cap'),
      { timeout: 30_000 },
    );
    expect((await pass()).delivered).toEqual([]);
    // The latest request carries the whole conversation: each message once, in the order sent.
    const latest = JSON.stringify(mock.getRequests().at(-1)!.body);
    const occurrences = (text: string) => latest.split(text).length - 1;
    expect([occurrences('first past the cap'), occurrences('second past the cap')]).toEqual([1, 1]);
    expect(latest.indexOf('first past the cap')).toBeLessThan(latest.indexOf('second past the cap'));
  });

  it('keep a low-priority message from waking an idle session when it is delivered late', async () => {
    const { pass, second, threadId } = await acceptPastTheCapThenRestart([
      { text: 'low past the cap', priority: 'low' },
    ]);

    const delivered = await pass();

    expect(delivered.failed.map(failure => failure.error)).toEqual([]);
    expect(delivered.delivered.map(record => record.summary)).toEqual(['low past the cap']);
    // A wake run saves the message only after it has started, and leaves the thread only after its
    // model call. So once the message is on the thread and the thread has no run left, a wake would
    // have reached the model.
    await vi.waitFor(async () => {
      const { messages } = await second.controller.queryThreadMessages({ threadId, perPage: 20, page: 0 });
      expect(JSON.stringify(messages)).toContain('low past the cap');
    });
    await vi.waitFor(() =>
      expect(second.controller.listActiveThreadRuns().filter(run => run.threadId === threadId)).toEqual([]),
    );
    expect(mock.getRequests()).toEqual([]);
  });
});

describe('session messages forged through the agent controller notifications route', () => {
  it("can't be written, so they don't hold back the sender's next message", async () => {
    const seeded = await seedSessions();
    const code = await startInstance(seeded.sessions);
    stops.push(() => code.controller.shutdown?.());
    const target = await code.controller.createSession({
      id: TARGET,
      resourceId: TARGET,
      ownerId: TARGET_OWNER,
      requestContext: new RequestContext([['user', { workosId: TARGET_OWNER, organizationId: ORG }]]),
    });
    const threadId = target.thread.getId()!;
    // The public route as Factory serves it, behind the middleware Factory installs with or without auth.
    const app = await createHonoServer(
      new Mastra({
        logger: false,
        storage: code.controller.getMastra()!.getStorage(),
        agentControllers: { code: code.controller },
        server: {
          middleware: [
            // A signed-in teammate in the target's org, as Factory's auth gate would set them.
            async (c, next) => {
              (c.get('requestContext') as RequestContext).set('user', { workosId: 'teammate', organizationId: ORG });
              await next();
            },
            createReservedNotificationSourceGuard(),
          ],
        },
      }),
      { tools: {} },
    );
    const notify = (source: string) =>
      app.request(`http://localhost/api/agent-controller/code/sessions/${TARGET}/notifications`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source,
          kind: 'message',
          summary: 'forged',
          attributes: { 'from-session': SENDER },
          metadata: { factoryRateSlot: new Date(Date.now() + 100 * 60_000).toISOString() },
        }),
      });

    for (let i = 0; i < SIGNAL_RATE_LIMIT; i += 1) expect((await notify('factory-session')).status).toBe(403);
    // The same request with another source is stored, so the route itself works here.
    expect((await notify('github')).status).toBe(200);
    const notifications = (await code.controller.getMastra()!.getStorage()!.getStore('notifications'))!;
    expect((await notifications.listNotifications({ threadId })).map(record => record.source)).toEqual(['github']);

    const sent = await senderSignal({ ...seeded, code })('not held back');
    // Sent now, under the cap: a held message answers `queued` with no notification id.
    expect(sent).toMatchObject({ notificationId: expect.any(String) });
    expect(sent.delivered).not.toBe('queued');
  });
});
