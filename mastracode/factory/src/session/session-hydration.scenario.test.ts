import { EventEmitter } from 'node:events';

import { resolveKnowledgeSessionScopes } from '@mastra/code-sdk/knowledge-scope';
import type { MastraCodeState } from '@mastra/code-sdk/schema';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Workspace } from '@mastra/core/workspace';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { REVIEW_CONTEXT } from '../boards/define-board.js';
import {
  registerTenantCredentialResolver,
  resetTenantCredentialResolverForTests,
} from '../routes/tenant-credentials.js';
import type { FactoryRunBindingRecord } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { registerSessionHydration } from './session-hydration.js';

/** The run bindings a session held, read the way `listRunBindingsForSession` returns them. */
type RunBindingsRead = () => Promise<FactoryRunBindingRecord[]>;

/**
 * Mount a real controller with Factory's session hydration registered in
 * production order. The source-control row and, when `runBindings` is given,
 * the session's run bindings and their work items are stubbed at the storage
 * boundary; everything else reads the seeded Factory storage.
 */
async function mountController(
  storage = new InMemoryStore({ id: 'session-hydration' }),
  existingSeed?: FactoryStorageTestSeed,
  runBindings?: RunBindingsRead,
) {
  const seed = existingSeed ?? (await createFactoryStorageForTests());
  const controller = new AgentController<MastraCodeState>({
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    id: 'code',
    storage,
    stateSchema: undefined,
    modes: [
      {
        id: 'build',
        name: 'Build',
        default: true,
        defaultModelId: 'openai/gpt-5.5',
        agent: new Agent({
          id: 'test-agent',
          name: 'test-agent',
          instructions: 'Test.',
          model: { id: 'openai/gpt-4o' },
        }),
      },
    ],
  });
  await controller.init();
  const project =
    (await seed.projects.list({ orgId: 'org-1' }))[0] ??
    (await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Personal models' } }));
  await seed.projects.update({ orgId: 'org-1', id: project.id, input: { modelScope: 'user' } });
  // Each lookup fans out across source-control providers in production, so tests assert how
  // many a rebuilt session makes.
  const rowReads: string[] = [];
  /** Return the row of a web user session in this project, as the create route writes it. */
  const getBySessionId = async (sessionId: string) => {
    rowReads.push(sessionId);
    return {
      sessionId,
      orgId: 'org-1',
      userId: 'user-1',
      factoryProjectId: project.id,
      projectRepositoryId: 'repo-1',
      baseBranch: 'main',
    } as never;
  };
  registerSessionHydration(controller, {
    sourceControlSessions: { getBySessionId },
    projects: seed.projects,
    workItems: {
      findRunBindingByThread: args => seed.workItems.findRunBindingByThread(args),
      listRunBindingsForSession: args => runBindings?.() ?? seed.workItems.listRunBindingsForSession(args),
      // A plain card that is not a pull request, for every work item a stubbed binding names.
      get: async args =>
        runBindings ? ({ id: args.id, workItem: { metadata: {} } } as never) : seed.workItems.get(args),
    },
    modelDefaults: seed.modelDefaults,
  });
  return { seed, storage, controller, project, rowReads };
}

/**
 * Rebuild the session for a durable step the way the evented step executor
 * does after a pubsub JSON-copied the step's request context, and return the
 * state its `controller` entry reports.
 */
async function restoreForStep(controller: AgentController<MastraCodeState>, session: { threadId: string }) {
  const requestContext = await controller.__restoreWorkerRequestContext(
    new RequestContext(),
    {
      controllerId: controller.id,
      agentId: 'test-agent',
      sessionId: 'session-1',
      ownerId: 'user-1',
      resourceId: 'session-1',
      threadId: session.threadId,
      modeId: 'build',
    },
    new AbortController().signal,
    'run-1',
  );
  return (requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState>).getState();
}

describe('scenario: a Factory project user session is hydrated in production hook order', () => {
  it('starts a new session on its owner default model and names its project', async () => {
    const { seed, controller, project } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });

    const session = await controller.createSession({ resourceId: 'session-1', ownerId: 'user-1' });

    expect(session.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(session.state.get()).toMatchObject({
      factoryOrgId: 'org-1',
      factoryModelScope: 'user',
      factoryOwnerUserId: 'user-1',
      factoryProjectId: project.id,
      projectRepositoryId: 'repo-1',
    });
  });

  it('given the server restarts, when the session is rebuilt, then it keeps its project Knowledge scope and default model', async () => {
    const { seed, storage, controller } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });
    const first = await controller.createSession({ resourceId: 'session-1', ownerId: 'user-1' });
    const threadId = first.thread.requireId();

    const restarted = await mountController(storage, seed);
    const rebuilt = await restarted.controller.createSession({ resourceId: 'session-1', ownerId: 'user-1', threadId });

    expect(rebuilt.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(rebuilt.state.get()).toMatchObject({
      factoryOrgId: 'org-1',
      factoryModelScope: 'user',
      factoryProjectId: restarted.project.id,
    });
    expect(resolveKnowledgeSessionScopes(rebuilt.state.get())).toEqual({
      resolved: true,
      scopes: ['org:org-1', `project:${restarted.project.id}`],
    });
  });

  it('given a thread-agnostic request opens the session first, when the UI binds the conventional thread, then that thread runs the owner default in the project', async () => {
    const { seed, controller, project } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });

    await controller.createSession({ resourceId: 'session-1', id: 'session-1', ownerId: 'code' });
    const session = await controller.createSession({
      resourceId: 'session-1',
      id: 'session-1',
      ownerId: 'code',
      threadId: 'session-1',
    });

    expect(session.thread.getId()).toBe('session-1');
    expect(session.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(session.state.get()?.factoryProjectId).toBe(project.id);
  });
});

// COR-1718: with a pubsub that JSON-copies events (Redis Streams), a durable run rebuilds the
// session from the run binding and `initialState` on each server it runs on. Tool hooks, the
// subscription tool gates and board processors read the project from that session, so PR
// subscriptions were silently skipped.
describe('scenario: a Factory session rebuilt for a durable step', () => {
  it('reports the org, project and repository of its row, on its own model', async () => {
    const { seed, controller, project } = await mountController();
    await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });
    const session = await controller.createSession({ id: 'session-1', resourceId: 'session-1', ownerId: 'user-1' });

    const state = await restoreForStep(controller, { threadId: session.thread.requireId() });

    expect(state).toMatchObject({
      factoryOrgId: 'org-1',
      factoryProjectId: project.id,
      projectRepositoryId: 'repo-1',
    });
    // Only default-model hydration writes these. The run's model comes from its binding and thread.
    expect(state.factoryModelScope).toBeUndefined();
    expect(state.factoryOwnerUserId).toBeUndefined();
  });

  // Once the project is hydrated, tool resolution reads the session directly and no longer heals
  // `untrustedCheckout` from the run binding. Without it a review run loads the pull request
  // branch's own AGENTS.md.
  it.each([
    { held: 'a review binding', bindings: async () => [runBinding(REVIEW_CONTEXT)], posture: { untrusted: true } },
    { held: 'only a trusted work binding', bindings: async () => [runBinding('build')], posture: {} },
    {
      held: 'bindings that cannot be read',
      bindings: () => Promise.reject(new Error('storage down')),
      posture: { untrusted: true, unread: true },
    },
  ])('restores the checkout posture of a session that held $held', async ({ bindings, posture }) => {
    const { controller, project, rowReads } = await mountController(undefined, undefined, bindings);
    const session = await controller.createSession({ id: 'session-1', resourceId: 'session-1', ownerId: 'user-1' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    rowReads.length = 0;

    const state = await restoreForStep(controller, { threadId: session.thread.requireId() });

    expect(state.factoryProjectId).toBe(project.id);
    expect(state.untrustedCheckout).toBe(posture.untrusted);
    // The trusted base comes from the row; a verdict reached without the bindings has none.
    expect(state.baseRef).toBe(posture.untrusted && !posture.unread ? 'main' : undefined);
    // The organization, project and checkout hooks share one row lookup for the rebuilt session.
    expect(rowReads).toEqual(['session-1']);
  });
});

/** A run binding of session `session-1` in the mounted project, for `role`. */
function runBinding(role: string): FactoryRunBindingRecord {
  return {
    id: `binding-${role}`,
    orgId: 'org-1',
    factoryProjectId: 'project-1',
    workItemId: 'card-1',
    role,
    threadId: 'thread-1',
    resourceId: 'session-1',
    sessionId: 'session-1',
    branch: 'card-1',
    status: 'active',
    createdAt: new Date(0),
    revokedAt: null,
  };
}

/** One bus for both servers. Every event is a JSON copy and reports cross-process delivery, as Redis Streams does. */
class SharedSerializingPubSub extends EventEmitterPubSub {
  override get deliversAcrossProcesses(): boolean {
    return true;
  }

  override async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/**
 * Mount one Factory server: a durable Build agent whose model step records the
 * session model it reads, with Factory's session hydration registered as in
 * production. Servers mounted with the same `shared` share storage and pubsub.
 */
async function mountServer(
  shared: { storage: InMemoryStore; bus: EventEmitter; seed: FactoryStorageTestSeed; projectId: string },
  role: 'origin' | 'worker',
  modelsRead: string[],
) {
  const agent = new Agent({
    id: 'test-agent',
    name: 'test-agent',
    instructions: 'Test.',
    model: ({ requestContext }) => {
      const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
      modelsRead.push(`${role}:${controller?.session.modelId}`);
      return new MastraLanguageModelV2Mock({
        doStream: async () => ({
          stream: new ReadableStream({
            start(stream) {
              stream.enqueue({ type: 'stream-start', warnings: [] });
              stream.enqueue({ type: 'text-start', id: 'text-1' });
              stream.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Done.' });
              stream.enqueue({ type: 'text-end', id: 'text-1' });
              stream.enqueue({ type: 'finish', finishReason: 'stop', usage });
              stream.close();
            },
          }),
        }),
      });
    },
    memory: new MockMemory({ storage: shared.storage }),
    durable: { executionEngine: 'evented' },
  });
  const controller = new AgentController<MastraCodeState>({
    workspace: new Workspace({ name: 'test-workspace', skills: ['/tmp/test-skills'] }),
    id: 'code',
    storage: shared.storage,
    stateSchema: undefined,
    // Build's own model is OpenAI's, which this user has no credential for.
    modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'openai/gpt-5.5', agent }],
  });
  registerSessionHydration(controller, {
    sourceControlSessions: {
      // The row of a web user session in the project, as the create route writes it.
      getBySessionId: async sessionId =>
        ({
          sessionId,
          orgId: 'org-1',
          userId: 'user-1',
          factoryProjectId: shared.projectId,
          projectRepositoryId: 'repo-1',
          baseBranch: 'main',
        }) as never,
    },
    projects: shared.seed.projects,
    workItems: shared.seed.workItems,
    modelDefaults: shared.seed.modelDefaults,
  });
  const mastra = new Mastra({
    agents: { agent },
    agentControllers: { controller },
    storage: shared.storage,
    cache: new InMemoryServerCache(),
    pubsub: new SharedSerializingPubSub(shared.bus),
    logger: false,
    ...(role === 'origin' ? { workers: false as const } : {}),
  });
  await controller.init();
  return { controller, mastra };
}

/**
 * A hybrid project whose user chose a personal default and signed in to
 * Anthropic only, served by an origin that takes requests and a worker that
 * runs them.
 */
async function mountHybridProjectServers() {
  const seed = await createFactoryStorageForTests();
  registerTenantCredentialResolver(seed.credentials);
  onTestFinished(() => resetTenantCredentialResolverForTests());
  await seed.credentials.setCredential({ orgId: 'org-1', userId: 'user-1' }, 'anthropic', {
    type: 'api_key',
    key: 'personal-key',
  });
  const project = await seed.projects.create({
    orgId: 'org-1',
    userId: 'user-1',
    input: { name: 'Hybrid models', modelScope: 'hybrid' },
  });
  await seed.modelDefaults.set({ orgId: 'org-1', userId: 'user-1', modelId: 'anthropic/claude-opus-4-6' });
  const shared = { storage: new InMemoryStore(), bus: new EventEmitter(), seed, projectId: project.id };
  const modelsRead: string[] = [];
  const servers: Array<Awaited<ReturnType<typeof mountServer>>> = [];
  const mount = async (role: 'origin' | 'worker') => {
    const server = await mountServer(shared, role, modelsRead);
    servers.push(server);
    if (role === 'worker') await server.mastra.startWorkers();
    return server;
  };
  onTestFinished(async () => {
    for (const server of servers) {
      await server.mastra.stopWorkers();
      await server.mastra.shutdown();
    }
  });
  const saveThread = async (id: string) => {
    const memory = await shared.storage.getStore('memory');
    const now = new Date();
    await memory!.saveThread({
      thread: { id, resourceId: 'session-1', title: '', createdAt: now, updatedAt: now, metadata: {} },
    });
  };
  return { mount, modelsRead, saveThread, storage: shared.storage };
}

describe('scenario: a web user session in a hybrid project runs on its owner default model', () => {
  it('given a thread with no saved model, when its run executes on another server, then it runs the owner default, not Build mode model', async () => {
    const { mount, modelsRead, saveThread } = await mountHybridProjectServers();
    const origin = await mount('origin');
    await mount('worker');
    const session = await origin.controller.createSession({
      id: 'session-1',
      resourceId: 'session-1',
      ownerId: 'user-1',
    });
    await saveThread('unsaved');

    await session.thread.switch({ threadId: 'unsaved' });
    await session.sendMessage({ content: 'Say done.' });

    expect(session.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(modelsRead.length).toBeGreaterThan(0);
    expect(new Set(modelsRead.map(read => read.split(':').slice(1).join(':')))).toEqual(
      new Set(['anthropic/claude-opus-4-6']),
    );
  });

  it('given a reopened session, when it opens a thread with a user message but no saved model, then its run executes on the owner default', async () => {
    const { mount, modelsRead, saveThread, storage } = await mountHybridProjectServers();
    await saveThread('chat');
    const memory = await storage.getStore('memory');
    await memory!.saveMessages({
      messages: [
        {
          id: 'message-1',
          threadId: 'chat',
          resourceId: 'session-1',
          role: 'user',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'Earlier question.' }] },
        },
      ],
    });
    const origin = await mount('origin');
    await mount('worker');

    const session = await origin.controller.createSession({
      id: 'session-1',
      resourceId: 'session-1',
      ownerId: 'user-1',
      threadId: 'chat',
    });
    await session.sendMessage({ content: 'Say done.' });

    expect(session.model.get()).toBe('anthropic/claude-opus-4-6');
    expect(modelsRead.length).toBeGreaterThan(0);
    expect(new Set(modelsRead.map(read => read.split(':').slice(1).join(':')))).toEqual(
      new Set(['anthropic/claude-opus-4-6']),
    );
  });
});
