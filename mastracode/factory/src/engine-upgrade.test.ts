/**
 * Factory used to run its coding agent on the plain engine. A run parked on a tool approval then
 * is stored as a plain agent loop, which the evented agent Factory runs now cannot resume. On
 * boot, Factory ends such a run and wakes its session, so the call parks again, on the evented
 * engine, where a person's approval runs it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LLMock } from '@copilotkit/aimock';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { MastraSandbox } from '@mastra/core/workspace';
import type { ProviderStatus } from '@mastra/core/workspace';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkflowBoardEngine } from './board-engine/workflow-engine.js';
import { ENGINE_UPGRADE_CONTINUE } from './engine-upgrade.js';
import { MastraFactory } from './factory.js';
import { GithubIntegration } from './integrations/github/integration.js';
import { mountApiRoutes } from './routes/test-utils.js';
import { createFactorySecretEncryption } from './secret-encryption.js';
import type { ModelCredentialsStorage } from './storage/domains/credentials/base.js';
import { FACTORY_SESSION_NOTIFICATION_SOURCE } from './tools/deliver.js';

/** Set while the test boots the release before this one, which mounted the plain agent. */
const engine = vi.hoisted(() => ({ plain: false, wakeFails: false, scanFails: false }));
vi.mock('./engine-upgrade.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./engine-upgrade.js')>()),
  // The boot's second pass, so the test needn't wait a minute for it.
  UNSENT_GRACE_MS: 5_000,
  continueRunsParkedOnPlainEngine: async (
    ...args: Parameters<typeof import('./engine-upgrade.js').continueRunsParkedOnPlainEngine>
  ) => {
    if (engine.scanFails) {
      engine.scanFails = false;
      throw new Error('The workflow store is unavailable.');
    }
    const actual = await vi.importActual<typeof import('./engine-upgrade.js')>('./engine-upgrade.js');
    return actual.continueRunsParkedOnPlainEngine(...args);
  },
}));
vi.mock('./tools/deliver.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./tools/deliver.js')>();
  return {
    ...actual,
    deliverFactorySessionNotification: (...args: Parameters<typeof actual.deliverFactorySessionNotification>) => {
      if (engine.wakeFails && args[0].notification.kind === 'engine-upgrade')
        throw new Error('The session store is unavailable.');
      return actual.deliverFactorySessionNotification(...args);
    },
  };
});
vi.mock('@mastra/code-sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@mastra/code-sdk')>();
  return {
    ...actual,
    prepareAgentControllerMount: (config: Parameters<typeof actual.prepareAgentControllerMount>[0]) =>
      actual.prepareAgentControllerMount(engine.plain ? { ...config, agentEngine: undefined } : config),
  };
});

class TestSandbox extends MastraSandbox {
  readonly id = 'engine-upgrade-sandbox';
  readonly name = 'Engine upgrade sandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';
  constructor() {
    super({ name: 'Engine upgrade sandbox' });
  }
  async executeCommand(command: string) {
    return {
      exitCode: 0,
      stdout: command === 'pwd' ? '/home/test\n' : '',
      stderr: '',
      success: true,
      executionTimeMs: 0,
    };
  }
}

const ORG = 'upgrade-org';
const USER = 'upgrade-user';
const task = { id: 'upgrade-task', content: 'Record the task', status: 'pending', activeForm: 'Recording the task' };
const reply = 'The approved task is recorded.';

function userContext() {
  const requestContext = new RequestContext();
  requestContext.set('user', { workosId: USER, organizationId: ORG });
  return requestContext;
}

async function boot(url: string) {
  const storage = new LibSQLFactoryStorage({ id: 'engine-upgrade', url });
  const github = new GithubIntegration({
    appId: '123',
    privateKey: 'test-key',
    clientId: 'test-client',
    clientSecret: 'test-secret',
    slug: 'upgrade-test',
  });
  const factory = new MastraFactory({
    storage,
    auth: null,
    integrations: [github],
    sandbox: () => new TestSandbox(),
    stateSecret: 'engine-upgrade-test-state-secret',
    configVersion: 'engine-upgrade-v1',
    boardEngine: createWorkflowBoardEngine,
    secretEncryption: createFactorySecretEncryption({ primary: { id: 'test', key: Buffer.alloc(32, 7) } }),
  });
  const args = await factory.prepare();
  const mastra = new Mastra(args);
  const [controller] = Object.values(mastra.listAgentControllers());
  // Sessions this process creates, including one a wake brings back, ask before writing tasks.
  controller!.onSessionCreated(
    async session => {
      await session.permissions.setForTool({ toolName: 'task_write', policy: 'ask' });
    },
    { blocking: true },
  );
  await factory.finalize();
  const app = new Hono<{ Variables: { factoryAuthUser: { workosId: string; organizationId: string } } }>();
  app.use('*', async (c, next) => {
    c.set('factoryAuthUser', { workosId: USER, organizationId: ORG });
    await next();
  });
  mountApiRoutes(app, args.server?.apiRoutes?.flat() ?? []);
  const send = (method: string, path: string, body: unknown) =>
    app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const close = async () => {
    await factory.shutdown();
    await mastra.shutdown();
  };
  return { storage, mastra, controller: controller!, sourceControl: github.sourceControlStorage, send, close };
}

afterEach(() => {
  engine.plain = false;
  engine.wakeFails = false;
  vi.unstubAllEnvs();
});

describe('a Factory upgraded onto the evented engine', () => {
  it.each([
    ['', 'clean'],
    [', after a boot that could not wake its session', 'wake-failed'],
    [', after a boot that stored its continuation and stopped before sending it', 'stored-unsent'],
    [', after a boot that stopped moments ago before sending its continuation', 'stored-just-now'],
    [', whose stored continuation was dismissed before it was sent', 'dismissed'],
    [', after the boot could not list parked runs', 'scan-failed'],
  ] as const)(
    'parks again, on the evented engine, a tool call left waiting for approval on the plain one%s',
    async (_, before) => {
      const dir = mkdtempSync(join(tmpdir(), 'factory-engine-upgrade-'));
      const url = `file:${join(dir, 'factory.db')}`;
      const model = new LLMock({ port: 0 });
      model.on({ predicate: request => JSON.stringify(request).includes('Tasks updated:') }, { content: reply });
      model.on(
        { predicate: request => JSON.stringify(request).includes('new run engine') },
        { toolCalls: [{ id: 'call_evented', name: 'task_write', arguments: JSON.stringify({ tasks: [task] }) }] },
      );
      model.onMessage(/Record the task/, {
        toolCalls: [{ id: 'call_plain', name: 'task_write', arguments: JSON.stringify({ tasks: [task] }) }],
      });
      vi.stubEnv('MASTRA_APP_DATA_DIR', dir);
      vi.stubEnv('MASTRACODE_EXPERIMENTAL_AGENT', undefined);
      vi.stubEnv('MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY', '1');
      vi.stubEnv('MASTRACODE_DISABLE_TITLE_GENERATION', '1');
      vi.stubEnv('OPENAI_API_KEY', 'sk-upgrade-test');
      await model.start();
      vi.stubEnv('OPENAI_BASE_URL', `${model.url.replace(/\/+$/, '')}/v1`);
      let running: Awaited<ReturnType<typeof boot>> | undefined;
      try {
        // The release before: a session's task_write waits for its owner's approval, on the plain engine.
        engine.plain = true;
        running = await boot(url);
        const earlier = running;
        expect(earlier.mastra.getAgentById('code-agent').durable).toBeFalsy();
        await earlier.storage
          .getDomain<ModelCredentialsStorage>('model-credentials')
          .setCredential({ orgId: ORG }, 'openai', { type: 'api_key', key: 'sk-upgrade-test' });
        const { project } = await (await earlier.send('POST', '/web/factory/projects', { name: 'Upgrade' })).json();
        await earlier.send('PATCH', `/web/factory/projects/${project.id}`, { defaultModelId: 'openai/gpt-5.6-sol' });
        const installation = await earlier.sourceControl.installations.upsert({
          orgId: ORG,
          connectedByUserId: USER,
          externalId: '123',
        });
        const repository = await earlier.sourceControl.repositories.upsert({
          orgId: ORG,
          input: { installationId: installation.id, externalId: '456', slug: 'upgrade/project', defaultBranch: 'main' },
        });
        const connection = await earlier.sourceControl.connections.create({
          orgId: ORG,
          factoryProjectId: project.id,
          installationId: installation.id,
          createdByUserId: USER,
        });
        const projectRepository = await earlier.sourceControl.projectRepositories.link({
          orgId: ORG,
          connectionId: connection.id,
          repositoryId: repository.id,
        });
        const sessionId = randomUUID();
        const created = await earlier.send('POST', `/web/source-control/projects/${projectRepository.id}/sessions`, {
          sessionId,
        });
        expect(created.status, await created.text()).toBe(200);
        const requestContext = userContext();
        const session = (await earlier.controller.getSession(sessionId, requestContext))!;
        await session.state.set({ yolo: false });
        const threadId = session.thread.getId()!;
        const turn = session.sendMessage({ content: 'Record the task.', requestContext });
        void turn.catch(() => undefined);
        await expect.poll(() => session.hasPersistedToolApproval('call_plain'), { timeout: 20_000 }).toBe(true);
        if (before === 'stored-unsent' || before === 'stored-just-now' || before === 'dismissed') {
          // A boot on this release stored the keyed continuation, then stopped before sending it.
          const workflows = (await earlier.storage.getMastraStorage().getStore('workflows'))!;
          const [parked] = (await workflows.listWorkflowRuns({ workflowName: 'agentic-loop', status: 'suspended' }))
            .runs;
          const thread = await earlier.controller.queryThreadById({ threadId });
          const notifications = (await earlier.storage.getMastraStorage().getStore('notifications'))!;
          const stored = await notifications.createNotification({
            // Core's record id for a keyed notification, so the next boot's send finds it a duplicate.
            id: `idem-${createHash('sha256').update(`factory-engine-upgrade:${parked!.runId}`).digest('hex').slice(0, 32)}`,
            threadId,
            resourceId: thread!.resourceId,
            agentId: 'code-agent',
            source: FACTORY_SESSION_NOTIFICATION_SOURCE,
            kind: 'engine-upgrade',
            priority: 'high',
            summary: ENGINE_UPGRADE_CONTINUE,
            payload: { message: ENGINE_UPGRADE_CONTINUE },
            sourceId: parked!.runId,
            // Just inside the minute a process gets to send what it stored: the boot leaves it, and its
            // second pass, once the minute is up, queues it.
            createdAt: new Date(Date.now() - (before === 'stored-just-now' ? 57_000 : 5 * 60_000)),
          });
          if (before === 'dismissed') {
            await notifications.updateNotification({ id: stored.id, threadId, status: 'dismissed' });
          }
        }
        await running.close();
        running = undefined;

        engine.plain = false;
        // The boot's pass can't list the parked runs; its next pass, a moment later, can.
        engine.scanFails = before === 'scan-failed';
        if (before === 'wake-failed') {
          // The first boot on this release can't wake the session: the run stays parked for the next boot.
          engine.wakeFails = true;
          const warn = vi.spyOn(console, 'warn');
          running = await boot(url);
          await expect
            .poll(() => warn.mock.calls.some(call => String(call[0]).includes('could not continue run')), {
              timeout: 20_000,
            })
            .toBe(true);
          const workflows = (await running.storage.getMastraStorage().getStore('workflows'))!;
          expect(
            (await workflows.listWorkflowRuns({ workflowName: 'agentic-loop', status: 'suspended' })).runs,
          ).toHaveLength(1);
          warn.mockRestore();
          await running.close();
          running = undefined;
          engine.wakeFails = false;
        }

        // This release: the evented agent. The approval left waiting is asked again, and approving runs it.
        running = await boot(url);
        const after = running;
        expect(after.mastra.getAgentById('code-agent').durable).toMatchObject({ executionEngine: 'evented' });
        const workflows = (await after.storage.getMastraStorage().getStore('workflows'))!;
        await expect
          .poll(
            async () =>
              (await workflows.listWorkflowRuns({ workflowName: 'agentic-loop', status: 'suspended' })).runs.length,
            { timeout: 20_000 },
          )
          .toBe(0);
        const woken = await expect
          .poll(() => after.controller.getSession(sessionId, requestContext), { timeout: 20_000 })
          .toBeTruthy()
          .then(() => after.controller.getSession(sessionId, requestContext));
        await expect.poll(() => woken!.hasPersistedToolApproval('call_evented'), { timeout: 30_000 }).toBe(true);
        expect(await woken!.hasPersistedToolApproval('call_plain')).toBe(false);
        await woken!.respondToPersistedToolApproval({ toolCallId: 'call_evented', approved: true, requestContext });

        const threadState = (await after.storage.getMastraStorage().getStore('threadState'))!;
        await expect
          .poll(() => threadState.getState({ threadId, type: 'task' }), { timeout: 20_000 })
          .toMatchObject([task]);
      } finally {
        await running?.close();
        await model.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
