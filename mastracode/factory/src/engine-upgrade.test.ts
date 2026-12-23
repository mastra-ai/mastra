/**
 * Factory used to run its coding agent on the plain engine. A run suspended then is stored as a
 * plain agent loop. The evented agent Factory runs now leaves it alone at boot, and finishes it on
 * the plain engine when a person answers it.
 */
import { randomUUID } from 'node:crypto';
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
import { MastraFactory } from './factory.js';
import { GithubIntegration } from './integrations/github/integration.js';
import { mountApiRoutes } from './routes/test-utils.js';
import { createFactorySecretEncryption } from './secret-encryption.js';
import type { ModelCredentialsStorage } from './storage/domains/credentials/base.js';

/** Set while the test boots the release before this one, which mounted the plain agent. */
const engine = vi.hoisted(() => ({ plain: false }));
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
  // Sessions this process creates, including one reopened later, ask before writing tasks.
  controller!.onSessionCreated(
    async session => {
      await session.permissions.setForTool({ toolName: 'task_write', policy: 'ask' });
      await session.permissions.setForTool({ toolName: 'ask_user', policy: 'allow' });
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
  vi.unstubAllEnvs();
});

describe('a Factory upgraded onto the evented engine', () => {
  it.each(['approve', 'decline', 'answer', 'message, then approve'] as const)(
    'finishes a run suspended on the plain engine: %s',
    async how => {
      const dir = mkdtempSync(join(tmpdir(), 'factory-engine-upgrade-'));
      const url = `file:${join(dir, 'factory.db')}`;
      let declined = false;
      const model = new LLMock({ port: 0 });
      const includes = (text: string) => ({
        predicate: (request: unknown) => JSON.stringify(request).includes(text),
      });
      model.on(includes('Hello again'), { content: 'Hi back.' });
      model.on(includes('Tasks updated:'), { content: 'The approved task is recorded.' });
      model.on(includes('User answered: blue'), { content: 'Blue it is.' });
      model.on({ predicate: () => declined }, { content: 'Understood, moving on.' });
      model.onMessage(/Record the task/, {
        toolCalls: [
          how === 'answer'
            ? { id: 'call_plain', name: 'ask_user', arguments: JSON.stringify({ question: 'Which colour?' }) }
            : { id: 'call_plain', name: 'task_write', arguments: JSON.stringify({ tasks: [task] }) },
        ],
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
        await session.permissions.setForTool({ toolName: 'ask_user', policy: 'allow' });
        const threadId = session.thread.getId()!;
        const turn = session.sendMessage({ content: 'Record the task.', requestContext });
        void turn.catch(() => undefined);
        await expect
          .poll(async () => (await earlier.mastra.getAgentById('code-agent').listSuspendedRuns({ threadId })).total, {
            timeout: 20_000,
          })
          .toBe(1);
        await running.close();
        running = undefined;

        engine.plain = false;
        running = await boot(url);
        const after = running;
        const agent = after.mastra.getAgentById('code-agent');
        expect(agent.durable).toMatchObject({ executionEngine: 'evented' });
        const [run] = (await agent.listSuspendedRuns({ threadId })).runs;
        expect(run?.toolCalls).toMatchObject([{ toolCallId: 'call_plain' }]);

        // Opening the thread brings its session back, as the UI does.
        const thread = await after.controller.queryThreadById({ threadId });
        const reopened = await after.controller.createSession({
          id: threadId,
          resourceId: thread!.resourceId,
          ownerId: after.controller.id,
          threadId,
          resumeOnly: true,
          requestContext,
        });
        const messages = async () => JSON.stringify(await reopened.thread.listMessages({ threadId }));
        const threadState = (await after.storage.getMastraStorage().getStore('threadState'))!;
        const tasks = () => threadState.getState({ threadId, type: 'task' });

        if (how === 'answer') {
          await reopened.restoreStoredToolSuspension('call_plain', run!.runId);
          const claim = reopened.claimToolSuspension('call_plain', run!.runId);
          if (!claim.accepted) throw new Error(`the question could not be answered (${claim.reason})`);
          await reopened.respondToToolSuspension({ address: claim.address, resumeData: 'blue', requestContext });
          await expect.poll(messages, { timeout: 20_000 }).toContain('Blue it is.');
        } else {
          if (how === 'message, then approve') {
            await reopened.sendMessage({ content: 'Hello again', requestContext });
            await expect.poll(messages, { timeout: 20_000 }).toContain('Hi back.');
          }
          expect(await reopened.hasPersistedToolApproval('call_plain')).toBe(true);
          declined = how === 'decline';
          await reopened.respondToPersistedToolApproval({
            toolCallId: 'call_plain',
            approved: !declined,
            requestContext,
          });
          if (declined) {
            await expect.poll(messages, { timeout: 20_000 }).toContain('Understood, moving on.');
            expect(await tasks()).toBeUndefined();
          } else {
            await expect.poll(tasks, { timeout: 20_000 }).toMatchObject([task]);
          }
        }
        await expect.poll(async () => (await agent.listSuspendedRuns({ threadId })).total, { timeout: 20_000 }).toBe(0);
      } finally {
        await running?.close();
        await model.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
