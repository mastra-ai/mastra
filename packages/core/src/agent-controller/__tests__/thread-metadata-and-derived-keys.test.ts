import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../../agent';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { MastraLanguageModelV2Mock } from '../../test-utils/llm-mock';
import { AgentController } from '../agent-controller';
import type { AgentControllerRequestContext } from '../types';

vi.setConfig({ testTimeout: 30_000 });

type ScopeState = {
  memoryScope?: 'thread' | 'resource';
};

const scopeStateSchema = z.object({
  memoryScope: z.enum(['thread', 'resource']).optional(),
});

function createController({
  storage = new InMemoryStore(),
  defaultThreadMetadata,
  onMemoryResolve,
}: {
  storage?: InMemoryStore;
  defaultThreadMetadata?: () => Record<string, unknown> | undefined;
  onMemoryResolve?: (ctx: AgentControllerRequestContext<ScopeState> | undefined) => void;
} = {}) {
  const memory = new MockMemory({ storage });
  const resolveMemory = ({ requestContext }: { requestContext: RequestContext }) => {
    onMemoryResolve?.(requestContext.get('controller') as AgentControllerRequestContext<ScopeState> | undefined);
    return memory;
  };
  const agent = new Agent({
    id: 'test-agent',
    name: 'Test Agent',
    instructions: 'Test instructions',
    model: new MastraLanguageModelV2Mock({
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'text-start', id: 't1' });
            c.enqueue({ type: 'text-delta', id: 't1', delta: 'ok' });
            c.enqueue({ type: 'text-end', id: 't1' });
            c.enqueue({
              type: 'finish',
              finishReason: 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            c.close();
          },
        }),
      }),
    }),
    memory: resolveMemory,
  });

  const controller = new AgentController<ScopeState>({
    id: 'scope-controller',
    resourceId: 'res-1',
    storage,
    stateSchema: scopeStateSchema,
    threadDerivedStateKeys: ['memoryScope'],
    defaultThreadMetadata,
    memory: resolveMemory,
    modes: [{ id: 'default', name: 'Default', default: true, agent }],
  });

  return { controller, storage, memory };
}

describe('AgentController thread metadata and host-declared threadDerivedStateKeys', () => {
  it('saves metadata on the initial row for createSession() and thread.create(), with caller metadata overriding defaults', async () => {
    let defaultScope: 'thread' | 'resource' | undefined = 'thread';
    const { controller } = createController({
      defaultThreadMetadata: () => (defaultScope ? { memoryScope: defaultScope } : undefined),
    });
    await controller.init();

    // createSession() merges explicit metadata over defaultThreadMetadata (and ignores reserved keys).
    const session = await controller.createSession({
      id: 'session-1',
      ownerId: 'owner-1',
      metadata: { customTag: 'from-session', ownerId: 'spoofed' },
    });
    const startupId = session.thread.getId()!;
    const startupRow = await controller.queryThreadById({ threadId: startupId });
    expect(startupRow?.metadata?.memoryScope).toBe('thread');
    expect(startupRow?.metadata?.customTag).toBe('from-session');
    expect(startupRow?.metadata?.ownerId).toBe('owner-1');
    expect(session.state.get().memoryScope).toBe('thread');

    // thread.create({ metadata }) saves explicit metadata atomically on the new row and hydrates state,
    // without attaching internal bookkeeping like currentModelId to the emitted thread_created payload.
    const createdEvents: Array<{ id: string; metadata?: Record<string, unknown> }> = [];
    const unsubCreated = session.subscribe(event => {
      if (event.type === 'thread_created') createdEvents.push(event.thread);
    });
    defaultScope = undefined;
    const explicit = await session.thread.create({ metadata: { memoryScope: 'thread', customTag: 'from-create' } });
    unsubCreated();
    expect(createdEvents).toEqual([expect.objectContaining({ id: explicit.id })]);
    expect(createdEvents[0]?.metadata).toBeUndefined();
    const explicitRow = await controller.queryThreadById({ threadId: explicit.id });
    expect(explicitRow?.metadata?.memoryScope).toBe('thread');
    expect(explicitRow?.metadata?.customTag).toBe('from-create');
    expect(session.state.get().memoryScope).toBe('thread');

    // A plain thread.create() with no default resets the derived key back to initialState (undefined).
    const shared = await session.thread.create();
    const sharedRow = await controller.queryThreadById({ threadId: shared.id });
    expect(sharedRow?.metadata?.memoryScope).toBeUndefined();
    expect(session.state.get().memoryScope).toBeUndefined();
  });

  it('rebinds and restores host-declared threadDerivedStateKeys when switching between threads and across restarts', async () => {
    const storage = new InMemoryStore();
    const { controller } = createController({ storage });
    await controller.init();
    const session = await controller.createSession({ id: 'session-1', ownerId: 'owner-1', createInitialThread: false });

    const isolated = await session.thread.create({ metadata: { memoryScope: 'thread' } });
    const legacy = await session.thread.create();
    expect(session.state.get().memoryScope).toBeUndefined();

    // Switching to the isolated thread restores its declared derived key.
    await session.thread.switch({ threadId: isolated.id });
    expect(session.state.get().memoryScope).toBe('thread');

    // Switching back to the legacy thread clears the derived key back to initialState.
    await session.thread.switch({ threadId: legacy.id });
    expect(session.state.get().memoryScope).toBeUndefined();

    // A non-active execution view (e.g. a peer wake on the isolated thread while legacy is active)
    // resolves the isolated thread's metadata without touching the active thread's state.
    const peerContext = await (controller as any).buildRequestContext(session, undefined, {
      threadId: isolated.id,
      resourceId: 'res-1',
    });
    expect(peerContext.get('controller').getState().memoryScope).toBe('thread');
    expect(session.state.get().memoryScope).toBeUndefined();

    // A fresh controller after restart restores the isolated thread's scope in loadMetadata().
    const restarted = createController({ storage });
    await restarted.controller.init();
    const resumedSession = await restarted.controller.createSession({
      id: 'session-2',
      ownerId: 'owner-1',
      threadId: isolated.id,
    });
    expect(resumedSession.state.get().memoryScope).toBe('thread');
  });

  it('carries host-declared threadDerivedStateKeys onto cloned threads without copying other source metadata', async () => {
    const observedScopes: Array<{ threadId: string | null; memoryScope: unknown }> = [];
    const { controller, storage } = createController({
      onMemoryResolve: ctx => {
        if (ctx) observedScopes.push({ threadId: ctx.threadId, memoryScope: ctx.getState().memoryScope });
      },
    });
    await controller.init();
    const session = await controller.createSession({ id: 'session-1', ownerId: 'owner-1', createInitialThread: false });

    const isolated = await session.thread.create({ metadata: { memoryScope: 'thread', customTag: 'do-not-copy' } });
    // Switch away to a shared thread before cloning the inactive isolated thread.
    await session.thread.create();
    expect(session.state.get().memoryScope).toBeUndefined();

    observedScopes.length = 0;
    const cloned = await session.thread.clone({ sourceThreadId: isolated.id });
    const clonedRow = await controller.queryThreadById({ threadId: cloned.id });

    // Memory resolution during clone targeted the isolated source thread, not the shared active thread.
    expect(observedScopes[0]).toEqual({ threadId: isolated.id, memoryScope: 'thread' });
    // Declared derived key carried onto the clone; unrelated source metadata did not.
    expect(clonedRow?.metadata?.memoryScope).toBe('thread');
    expect(clonedRow?.metadata?.customTag).toBeUndefined();
    expect(session.state.get().memoryScope).toBe('thread');

    // Explicit metadata passed to clone() overrides the source thread's value.
    const overridden = await session.thread.clone({
      sourceThreadId: isolated.id,
      metadata: { memoryScope: 'resource' },
    });
    const overriddenRow = await controller.queryThreadById({ threadId: overridden.id });
    expect(overriddenRow?.metadata?.memoryScope).toBe('resource');
    expect(session.state.get().memoryScope).toBe('resource');

    // Verify storage row itself was written cleanly (no stale source fields).
    const rawMemory = await storage.getStore('memory');
    const rawCloned = await rawMemory!.getThreadById({ threadId: cloned.id });
    expect(rawCloned?.metadata?.memoryScope).toBe('thread');
    expect(rawCloned?.metadata?.customTag).toBeUndefined();
  });

  it('propagates host-declared threadDerivedStateKeys onto forked subagent threads', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const copyThreadSpy = vi.spyOn(memory, 'copyThread');
    const agent = new Agent({
      id: 'parent-agent',
      name: 'Parent Agent',
      instructions: 'Parent',
      model: new MastraLanguageModelV2Mock({
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: 'text-start', id: 'f1' });
              c.enqueue({ type: 'text-delta', id: 'f1', delta: 'fork reply' });
              c.enqueue({ type: 'text-end', id: 'f1' });
              c.enqueue({
                type: 'finish',
                finishReason: 'stop',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              });
              c.close();
            },
          }),
        }),
      }),
      memory,
    });
    const controller = new AgentController<ScopeState>({
      id: 'fork-controller',
      resourceId: 'res-fork',
      storage,
      stateSchema: scopeStateSchema,
      threadDerivedStateKeys: ['memoryScope'],
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
      subagents: [
        {
          id: 'explore',
          name: 'Explore',
          description: 'Explore',
          instructions: 'Explore',
        },
      ],
    });
    await controller.init();
    const session = await controller.createSession({
      id: 'fork-session',
      ownerId: 'owner-1',
      metadata: { memoryScope: 'thread' },
    });
    const parentId = session.thread.getId()!;

    // Invoke the controller's built-in subagent tool directly through buildToolsets to exercise cloneThreadForFork.
    const requestContext = await (controller as any).buildRequestContext(session);
    const toolsets = await (controller as any).buildToolsets(session, requestContext);
    const subagentTool = toolsets.controllerBuiltIn?.subagent;
    expect(subagentTool).toBeDefined();

    // Run copyThreadForFork via the tool's execute path (fork stream completes with mock model).
    await subagentTool.execute({ agentType: 'explore', task: 'inspect', forked: true }, { requestContext });

    expect(copyThreadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceThreadId: parentId,
        metadata: expect.objectContaining({
          memoryScope: 'thread',
          forkedSubagent: true,
          parentThreadId: parentId,
        }),
      }),
    );

    // The saved forked thread row carries memoryScope so cloning or resuming the fork later preserves it.
    const forkThreadId = (await copyThreadSpy.mock.results[0]!.value).thread.id;
    const forkRow = await controller.queryThreadById({ threadId: forkThreadId });
    expect(forkRow?.metadata?.memoryScope).toBe('thread');
    const cloneOfFork = await session.thread.clone({ sourceThreadId: forkThreadId });
    const cloneOfForkRow = await controller.queryThreadById({ threadId: cloneOfFork.id });
    expect(cloneOfForkRow?.metadata?.memoryScope).toBe('thread');
    expect(cloneOfForkRow?.metadata?.forkedSubagent).toBeUndefined();
  });

  it('restores and persists host-declared threadDerivedStateKeys in durable worker contexts', async () => {
    const storage = new InMemoryStore();
    const { controller } = createController({ storage });
    await controller.init();

    const session = await controller.createSession({
      id: 'worker-session',
      ownerId: 'owner-1',
      metadata: { memoryScope: 'thread' },
    });
    const threadId = session.thread.getId()!;

    // Fresh worker controller (no live interactive session) restores the execution view.
    const worker = createController({ storage });
    await worker.controller.init();
    const restored = await worker.controller.__restoreWorkerRequestContext(
      new RequestContext(),
      {
        sessionId: 'worker-session',
        resourceId: 'res-1',
        threadId,
        ownerId: 'owner-1',
        modeId: 'default',
        agentId: 'test-agent',
      },
      new AbortController().signal,
      undefined,
    );
    const workerCtx = restored.get('controller') as AgentControllerRequestContext<ScopeState>;
    expect(workerCtx.getState().memoryScope).toBe('thread');

    // Updating a declared thread-derived key from the durable worker persists back to thread metadata.
    await workerCtx.setState({ memoryScope: 'resource' });
    expect(workerCtx.getState().memoryScope).toBe('resource');
    const updatedRow = await worker.controller.queryThreadById({ threadId });
    expect(updatedRow?.metadata?.memoryScope).toBe('resource');
  });

  it('preserves host-declared threadDerivedStateKeys when loadMetadata hits a transient read failure on resume or switch', async () => {
    const storage = new InMemoryStore();
    const { controller } = createController({ storage });
    await controller.init();

    const session = await controller.createSession({ id: 'session-1', ownerId: 'owner-1', createInitialThread: false });
    const isolated = await session.thread.create({ metadata: { memoryScope: 'thread' } });
    const shared = await session.thread.create();
    expect(session.state.get().memoryScope).toBeUndefined();

    // Fail the second getThreadById call during switch() (i.e. inside loadMetadata).
    const memoryStore = (await storage.getStore('memory'))!;
    const realGetThreadById = memoryStore.getThreadById.bind(memoryStore);
    let switchReads = 0;
    const switchSpy = vi.spyOn(memoryStore, 'getThreadById').mockImplementation(async args => {
      switchReads++;
      if (switchReads === 2) throw new Error('transient switch metadata read failure');
      return realGetThreadById(args);
    });
    try {
      await session.thread.switch({ threadId: isolated.id });
      expect(session.state.get().memoryScope).toBe('thread');
    } finally {
      switchSpy.mockRestore();
    }

    // Switch back to shared, then resume isolated on a fresh controller with a transient loadMetadata failure.
    await session.thread.switch({ threadId: shared.id });
    expect(session.state.get().memoryScope).toBeUndefined();

    const observedScopes: Array<unknown> = [];
    const restarted = createController({
      storage,
      onMemoryResolve: ctx => observedScopes.push(ctx?.getState().memoryScope),
    });
    await restarted.controller.init();

    let resumeReads = 0;
    const resumeSpy = vi.spyOn(memoryStore, 'getThreadById').mockImplementation(async args => {
      resumeReads++;
      if (resumeReads === 2) throw new Error('transient resume metadata read failure');
      return realGetThreadById(args);
    });
    try {
      const resumed = await restarted.controller.createSession({
        id: 'session-2',
        ownerId: 'owner-1',
        threadId: isolated.id,
      });
      expect(resumed.state.get().memoryScope).toBe('thread');
      await (restarted.controller as any).resolveMemory(resumed);
      expect(observedScopes[observedScopes.length - 1]).toBe('thread');
    } finally {
      resumeSpy.mockRestore();
    }
  });

  it('ignores obsolete values in one declared key without blocking valid siblings on switch or inactive execution views', async () => {
    type MultiKeyState = {
      obsoleteKey?: 'v2';
      memoryScope?: 'thread' | 'resource';
    };
    const multiKeySchema = z.object({
      obsoleteKey: z.enum(['v2']).optional(),
      memoryScope: z.enum(['thread', 'resource']).optional(),
    });
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'multi-agent',
      name: 'Multi Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const controller = new AgentController<MultiKeyState>({
      id: 'multi-controller',
      resourceId: 'res-multi',
      storage,
      stateSchema: multiKeySchema,
      threadDerivedStateKeys: ['obsoleteKey', 'memoryScope'],
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'multi-1', ownerId: 'owner-1', createInitialThread: false });

    const threadWithObsolete = await session.thread.create({
      metadata: { obsoleteKey: 'removed-v1', memoryScope: 'thread' },
    });
    expect(session.state.get().memoryScope).toBe('thread');
    expect(session.state.get().obsoleteKey).toBeUndefined();

    const otherThread = await session.thread.create();
    expect(session.state.get().memoryScope).toBeUndefined();

    // Inactive execution view filters obsoleteKey via stateSchema while keeping memoryScope.
    const inactiveCtx = await (controller as any).buildRequestContext(session, undefined, {
      threadId: threadWithObsolete.id,
      resourceId: 'res-multi',
    });
    const inactiveController = inactiveCtx.get('controller') as AgentControllerRequestContext<MultiKeyState>;
    expect(inactiveController.getState().memoryScope).toBe('thread');
    expect(inactiveController.getState().obsoleteKey).toBeUndefined();
    await inactiveController.setState({ obsoleteKey: 'v2' });
    expect(inactiveController.getState().obsoleteKey).toBe('v2');

    // Restore obsolete metadata row and verify switch() hydrates valid sibling without being blocked.
    const memoryStore = (await storage.getStore('memory'))!;
    const raw = (await memoryStore.getThreadById({ threadId: threadWithObsolete.id }))!;
    await memoryStore.saveThread({
      thread: {
        ...raw,
        metadata: { ...raw.metadata, obsoleteKey: 'removed-v1', memoryScope: 'thread' },
      },
    });
    await session.thread.switch({ threadId: otherThread.id });
    await session.thread.switch({ threadId: threadWithObsolete.id });
    expect(session.state.get().memoryScope).toBe('thread');
    expect(session.state.get().obsoleteKey).toBeUndefined();
  });

  it('preserves host-declared threadDerivedStateKeys in cloneToCurrentResource() when caller supplies unrelated metadata', async () => {
    const storage = new InMemoryStore();
    const { controller } = createController({ storage });
    await controller.init();

    const sourceSession = await controller.createSession({
      id: 'source-session',
      resourceId: 'res-source',
      ownerId: 'owner-1',
      metadata: { memoryScope: 'thread', projectPath: '/repo/source' },
    });
    const sourceThreadId = sourceSession.thread.getId()!;

    const targetSession = await controller.createSession({
      id: 'target-session',
      resourceId: 'res-target',
      ownerId: 'owner-1',
      createInitialThread: false,
    });
    const cloned = await targetSession.thread.cloneToCurrentResource({
      threadId: sourceThreadId,
      expectedResourceId: 'res-source',
      expectedProjectPath: '/repo/source',
      metadata: { projectPath: '/repo/target' },
    });
    const clonedRow = await controller.queryThreadById({ threadId: cloned.id });
    expect(clonedRow?.metadata?.memoryScope).toBe('thread');
    expect(clonedRow?.metadata?.projectPath).toBe('/repo/target');
    expect(targetSession.state.get().memoryScope).toBe('thread');

    // Explicit override on cloneToCurrentResource still wins.
    const overridden = await targetSession.thread.cloneToCurrentResource({
      threadId: sourceThreadId,
      expectedResourceId: 'res-source',
      expectedProjectPath: '/repo/source',
      metadata: { projectPath: '/repo/target', memoryScope: 'resource' },
    });
    const overriddenRow = await controller.queryThreadById({ threadId: overridden.id });
    expect(overriddenRow?.metadata?.memoryScope).toBe('resource');
    expect(targetSession.state.get().memoryScope).toBe('resource');
  });

  it('seeds host-declared threadDerivedStateKeys before loadMetadata completes during switch()', async () => {
    const observedScopes: Array<{ threadId: string | null; memoryScope: unknown }> = [];
    const storage = new InMemoryStore();
    const { controller } = createController({
      storage,
      onMemoryResolve: ctx => {
        if (ctx) observedScopes.push({ threadId: ctx.threadId, memoryScope: ctx.getState().memoryScope });
      },
    });
    await controller.init();
    const session = await controller.createSession({
      id: 'switch-race',
      ownerId: 'owner-1',
      createInitialThread: false,
    });
    const isolated = await session.thread.create({ metadata: { memoryScope: 'thread' } });
    await session.thread.create();
    expect(session.state.get().memoryScope).toBeUndefined();

    const memoryStore = (await storage.getStore('memory'))!;
    const realGetThreadById = memoryStore.getThreadById.bind(memoryStore);
    const secondReadEntered = Promise.withResolvers<void>();
    const releaseSecondRead = Promise.withResolvers<void>();
    let reads = 0;
    const spy = vi.spyOn(memoryStore, 'getThreadById').mockImplementation(async args => {
      reads++;
      if (reads === 2) {
        secondReadEntered.resolve();
        await releaseSecondRead.promise;
      }
      return realGetThreadById(args);
    });

    const switching = session.thread.switch({ threadId: isolated.id });
    try {
      await secondReadEntered.promise;
      // Target thread is now active while loadMetadata() is still paused: getMemory() must already see 'thread'.
      expect(session.thread.getId()).toBe(isolated.id);
      observedScopes.length = 0;
      await session.getMemory();
      expect(observedScopes[observedScopes.length - 1]).toEqual({
        threadId: isolated.id,
        memoryScope: 'thread',
      });
    } finally {
      releaseSecondRead.resolve();
      await switching;
      spy.mockRestore();
    }
  });

  it('preserves coupled cross-field schema refinements on create, switch, and inactive execution views', async () => {
    type CoupledState = {
      minBudget?: number;
      maxBudget?: number;
      obsoleteKey?: 'v2';
    };
    const coupledSchema = z
      .object({
        minBudget: z.number().optional(),
        maxBudget: z.number().optional(),
        obsoleteKey: z.enum(['v2']).optional(),
      })
      .refine(
        value =>
          (value.minBudget === undefined && value.maxBudget === undefined) ||
          (value.minBudget !== undefined && value.maxBudget !== undefined && value.minBudget <= value.maxBudget),
        { message: 'minBudget and maxBudget must be set together with minBudget <= maxBudget' },
      );

    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'coupled-agent',
      name: 'Coupled Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const controller = new AgentController<CoupledState>({
      id: 'coupled-controller',
      resourceId: 'res-coupled',
      storage,
      stateSchema: coupledSchema,
      threadDerivedStateKeys: ['minBudget', 'maxBudget', 'obsoleteKey'],
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'coupled-1', ownerId: 'owner-1', createInitialThread: false });

    // Create with valid coupled pair + obsolete sibling -> keeps coupled pair, drops obsolete key.
    const coupledThread = await session.thread.create({
      metadata: { minBudget: 10, maxBudget: 25, obsoleteKey: 'removed-v1' },
    });
    expect(session.state.get().minBudget).toBe(10);
    expect(session.state.get().maxBudget).toBe(25);
    expect(session.state.get().obsoleteKey).toBeUndefined();

    // Switch away and inspect via inactive execution view -> coupled pair preserved, obsolete key dropped.
    await session.thread.create();
    expect(session.state.get().minBudget).toBeUndefined();
    const inactiveCtx = await (controller as any).buildRequestContext(session, undefined, {
      threadId: coupledThread.id,
      resourceId: 'res-coupled',
    });
    const inactiveState = (inactiveCtx.get('controller') as AgentControllerRequestContext<CoupledState>).getState();
    expect(inactiveState.minBudget).toBe(10);
    expect(inactiveState.maxBudget).toBe(25);
    expect(inactiveState.obsoleteKey).toBeUndefined();

    // Switch back -> coupled pair restored on active session state.
    await session.thread.switch({ threadId: coupledThread.id });
    expect(session.state.get().minBudget).toBe(10);
    expect(session.state.get().maxBudget).toBe(25);
    expect(session.state.get().obsoleteKey).toBeUndefined();
  });

  it('rebinds threadDerivedStateKeys before emitting model_changed during switch()', async () => {
    const observedInListener: Array<{ eventType: string; threadId: string | null; memoryScope: unknown }> = [];
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    let latestResolved: { threadId: string | null; memoryScope: unknown } | undefined;
    const resolveMemory = ({ requestContext }: { requestContext: RequestContext }) => {
      const ctx = requestContext.get('controller') as AgentControllerRequestContext<ScopeState> | undefined;
      latestResolved = ctx ? { threadId: ctx.threadId, memoryScope: ctx.getState().memoryScope } : undefined;
      return memory;
    };
    const agent = new Agent({
      id: 'switch-event-agent',
      name: 'Switch Event Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory: resolveMemory,
    });
    const controller = new AgentController<ScopeState>({
      id: 'switch-event-controller',
      resourceId: 'res-switch-event',
      storage,
      stateSchema: scopeStateSchema,
      threadDerivedStateKeys: ['memoryScope'],
      memory: resolveMemory,
      modes: [{ id: 'default', name: 'Default', default: true, defaultModelId: 'openai/gpt-5.5', agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'switch-ev', ownerId: 'owner-1', createInitialThread: false });

    const isolated = await session.thread.create({ metadata: { memoryScope: 'thread' } });
    await session.model.switch('anthropic/claude-opus-4-6');
    const shared = await session.thread.create();
    await session.model.switch('anthropic/claude-sonnet-4-5');

    const pendingChecks: Promise<void>[] = [];
    session.subscribe(event => {
      if (event.type === 'model_changed' || event.type === 'mode_changed') {
        const snapshot = {
          eventType: event.type,
          threadId: session.thread.getId(),
          memoryScope: session.state.get().memoryScope,
        };
        observedInListener.push(snapshot);
        pendingChecks.push(
          session.getMemory().then(() => {
            expect(latestResolved).toEqual({
              threadId: snapshot.threadId,
              memoryScope: snapshot.memoryScope,
            });
          }),
        );
      }
    });

    // Shared -> isolated: listener on model_changed sees isolated threadId + memoryScope: 'thread'.
    await session.thread.switch({ threadId: isolated.id });
    await Promise.all(pendingChecks.splice(0));
    expect(observedInListener.length).toBeGreaterThan(0);
    for (const obs of observedInListener) {
      expect(obs.threadId).toBe(isolated.id);
      expect(obs.memoryScope).toBe('thread');
    }

    // Isolated -> shared: listener on model_changed sees shared threadId + memoryScope: undefined.
    observedInListener.length = 0;
    await session.thread.switch({ threadId: shared.id });
    await Promise.all(pendingChecks.splice(0));
    expect(observedInListener.length).toBeGreaterThan(0);
    for (const obs of observedInListener) {
      expect(obs.threadId).toBe(shared.id);
      expect(obs.memoryScope).toBeUndefined();
    }
  });

  it('preserves refinements coupling host-declared and built-in keys plus unkeyed root refinements', async () => {
    type RefinedState = {
      memoryScope?: 'thread';
      thinkingLevel?: 'low' | 'high';
      lower?: number;
      upper?: number;
      deprecatedMode?: string;
    };
    const refinedSchema = z
      .object({
        memoryScope: z.enum(['thread']).optional(),
        thinkingLevel: z.enum(['low', 'high']).optional(),
        lower: z.number().optional(),
        upper: z.number().optional(),
        deprecatedMode: z.string().optional(),
      })
      .refine(v => !(v.memoryScope === 'thread' && v.thinkingLevel !== 'high'), {
        message: 'isolated threads require high thinkingLevel',
      })
      .refine(
        v =>
          (v.lower === undefined && v.upper === undefined) ||
          (v.lower !== undefined && v.upper !== undefined && v.lower <= v.upper),
        { message: 'lower and upper must be set together' },
      )
      .refine(v => v.deprecatedMode !== 'legacy', {
        message: 'legacy mode is no longer supported',
      });

    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'refined-agent',
      name: 'Refined Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const controller = new AgentController<RefinedState>({
      id: 'refined-controller',
      resourceId: 'res-refined',
      storage,
      stateSchema: refinedSchema,
      threadDerivedStateKeys: ['memoryScope', 'lower', 'upper', 'deprecatedMode'],
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'refined-1', ownerId: 'owner-1', createInitialThread: false });

    // Create with coupled lower/upper pair + unkeyed root-refined deprecatedMode -> pair survives, deprecatedMode dropped.
    const thread = await session.thread.create({
      metadata: {
        lower: 5,
        upper: 15,
        deprecatedMode: 'legacy',
      },
    });
    expect(session.state.get()).toMatchObject({ lower: 5, upper: 15 });
    expect(session.state.get().deprecatedMode).toBeUndefined();

    // Persist a refinement coupling host-declared memoryScope with built-in thinkingLevel.
    await session.state.set({ memoryScope: 'thread', thinkingLevel: 'high' });
    expect(session.state.get()).toMatchObject({
      memoryScope: 'thread',
      thinkingLevel: 'high',
      lower: 5,
      upper: 15,
    });

    // Switch away, verify inactive execution view and switch() both preserve all four valid keys
    // while still dropping deprecatedMode from storage.
    await session.thread.create();
    expect(session.state.get().memoryScope).toBeUndefined();
    expect(session.state.get().thinkingLevel).toBeUndefined();

    const inactiveCtx = await (controller as any).buildRequestContext(session, undefined, {
      threadId: thread.id,
      resourceId: 'res-refined',
    });
    const inactiveState = (inactiveCtx.get('controller') as AgentControllerRequestContext<RefinedState>).getState();
    expect(inactiveState).toMatchObject({
      memoryScope: 'thread',
      thinkingLevel: 'high',
      lower: 5,
      upper: 15,
    });
    expect(inactiveState.deprecatedMode).toBeUndefined();

    await session.thread.switch({ threadId: thread.id });
    expect(session.state.get()).toMatchObject({
      memoryScope: 'thread',
      thinkingLevel: 'high',
      lower: 5,
      upper: 15,
    });
    expect(session.state.get().deprecatedMode).toBeUndefined();
  });

  it('captures previous mode/model on retained execution views before rebinding on switch', async () => {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'retained-sel-agent',
      name: 'Retained Selection Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const controller = new AgentController<ScopeState>({
      id: 'retained-sel-controller',
      resourceId: 'res-retained-sel',
      storage,
      stateSchema: scopeStateSchema,
      threadDerivedStateKeys: ['memoryScope'],
      memory,
      modes: [
        { id: 'build', name: 'Build', default: true, defaultModelId: 'openai/gpt-5.5', agent },
        { id: 'plan', name: 'Plan', defaultModelId: 'anthropic/claude-opus-4-6', agent },
      ],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'ret-1', ownerId: 'owner-1', createInitialThread: false });

    const threadA = await session.thread.create({ metadata: { memoryScope: 'thread' } });
    await session.mode.switch({ modeId: 'plan' });
    await session.model.switch('anthropic/claude-sonnet-4-5');

    // Retain an execution view for threadA, then switch away to threadB.
    const viewA = (session.state as any).retain();
    try {
      await session.thread.create();
      expect(session.mode.get()).toBe('build');
      expect(session.model.get()).toBe('openai/gpt-5.5');
      // Retained view for threadA must keep threadA's captured mode/model after switching away.
      expect(viewA.selection()).toEqual({ modeId: 'plan', modelId: 'anthropic/claude-sonnet-4-5' });
      expect(viewA.get().memoryScope).toBe('thread');

      // Switch back to threadA and verify selection restores too.
      await session.thread.switch({ threadId: threadA.id });
      expect(session.mode.get()).toBe('plan');
      expect(session.model.get()).toBe('anthropic/claude-sonnet-4-5');

      // Mutate threadA's persisted memoryScope in storage while inactive, then switch back:
      // selection events must observe the fresh persisted scope rather than the stale retained value.
      const threadB = await session.thread.create();
      expect(session.thread.getId()).toBe(threadB.id);
      const memoryStore = (await storage.getStore('memory'))!;
      const rawA = (await memoryStore.getThreadById({ threadId: threadA.id }))!;
      await memoryStore.saveThread({
        thread: { ...rawA, metadata: { ...rawA.metadata, memoryScope: 'resource' } },
      });

      const observedDuringSwitch: Array<{ type: string; memoryScope: unknown }> = [];
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'mode_changed' || event.type === 'model_changed') {
          observedDuringSwitch.push({ type: event.type, memoryScope: session.state.get().memoryScope });
        }
      });
      try {
        await session.thread.switch({ threadId: threadA.id });
      } finally {
        unsubscribe();
      }
      expect(observedDuringSwitch.length).toBeGreaterThan(0);
      for (const obs of observedDuringSwitch) {
        expect(obs.memoryScope).toBe('resource');
      }
      expect(session.state.get().memoryScope).toBe('resource');

      // Clearing the entire metadata bag on the row (metadata: undefined) also resets retained state.
      await session.thread.switch({ threadId: threadB.id });
      const rawA2 = (await memoryStore.getThreadById({ threadId: threadA.id }))!;
      await memoryStore.saveThread({ thread: { ...rawA2, metadata: undefined } });
      observedDuringSwitch.length = 0;
      const unsubClear = session.subscribe(event => {
        if (event.type === 'mode_changed' || event.type === 'model_changed') {
          observedDuringSwitch.push({ type: event.type, memoryScope: session.state.get().memoryScope });
        }
      });
      try {
        await session.thread.switch({ threadId: threadA.id });
      } finally {
        unsubClear();
      }
      expect(session.state.get().memoryScope).toBeUndefined();
      for (const obs of observedDuringSwitch) {
        expect(obs.memoryScope).toBeUndefined();
      }
    } finally {
      viewA.release();
    }
  });

  it('applies schema transforms once on switch, fresh resume, and inactive views', async () => {
    type TransformState = {
      bumped?: number;
      parsed?: number;
    };
    const transformSchema = z.object({
      bumped: z
        .number()
        .transform(n => n + 1)
        .optional(),
      parsed: z
        .string()
        .transform(s => Number(s))
        .optional(),
    });
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'transform-agent',
      name: 'Transform Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const makeController = () =>
      new AgentController<TransformState>({
        id: 'transform-controller',
        resourceId: 'res-transform',
        storage,
        stateSchema: transformSchema,
        threadDerivedStateKeys: ['bumped', 'parsed'],
        memory,
        modes: [{ id: 'default', name: 'Default', default: true, agent }],
      });

    const controller = makeController();
    await controller.init();
    const session = await controller.createSession({ id: 'tr-1', ownerId: 'owner-1', createInitialThread: false });
    const thread = await session.thread.create({ metadata: { bumped: 10, parsed: '42' } });
    expect(session.state.get()).toMatchObject({ bumped: 11, parsed: 42 });

    // Switch away -> inactive view transforms once -> switch back transforms once (not twice!).
    await session.thread.create();
    const inactiveCtx = await (controller as any).buildRequestContext(session, undefined, {
      threadId: thread.id,
      resourceId: 'res-transform',
    });
    expect(inactiveCtx.get('controller').getState()).toMatchObject({ bumped: 11, parsed: 42 });

    await session.thread.switch({ threadId: thread.id });
    expect(session.state.get()).toMatchObject({ bumped: 11, parsed: 42 });

    // Fresh controller exact-thread resume transforms string->number cleanly without losing it.
    const restarted = makeController();
    await restarted.init();
    const resumed = await restarted.createSession({ id: 'tr-2', ownerId: 'owner-1', threadId: thread.id });
    expect(resumed.state.get()).toMatchObject({ bumped: 11, parsed: 42 });
  });

  it('recovers coupled pairs with 9+ metadata keys when an unkeyed root refinement rejects one obsolete key', async () => {
    type WideState = {
      k1?: string;
      k2?: string;
      k3?: string;
      k4?: string;
      k5?: string;
      k6?: string;
      lower?: number;
      upper?: number;
      deprecatedMode?: string;
    };
    const wideSchema = z
      .object({
        k1: z.string().optional(),
        k2: z.string().optional(),
        k3: z.string().optional(),
        k4: z.string().optional(),
        k5: z.string().optional(),
        k6: z.string().optional(),
        lower: z.number().optional(),
        upper: z.number().optional(),
        deprecatedMode: z.string().optional(),
      })
      .refine(
        v =>
          (v.lower === undefined && v.upper === undefined) ||
          (v.lower !== undefined && v.upper !== undefined && v.lower <= v.upper),
        { message: 'lower and upper must be set together' },
      )
      .refine(v => v.deprecatedMode !== 'legacy', { message: 'legacy mode removed' });

    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'wide-agent',
      name: 'Wide Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const controller = new AgentController<WideState>({
      id: 'wide-controller',
      resourceId: 'res-wide',
      storage,
      stateSchema: wideSchema,
      threadDerivedStateKeys: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'lower', 'upper', 'deprecatedMode'],
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'wide-1', ownerId: 'owner-1', createInitialThread: false });

    const thread = await session.thread.create({
      metadata: {
        k1: 'a',
        k2: 'b',
        k3: 'c',
        k4: 'd',
        k5: 'e',
        k6: 'f',
        lower: 2,
        upper: 8,
        deprecatedMode: 'legacy',
      },
    });
    expect(session.state.get()).toMatchObject({ k1: 'a', k6: 'f', lower: 2, upper: 8 });
    expect(session.state.get().deprecatedMode).toBeUndefined();

    await session.thread.create();
    const inactiveCtx = await (controller as any).buildRequestContext(session, undefined, {
      threadId: thread.id,
      resourceId: 'res-wide',
    });
    expect(inactiveCtx.get('controller').getState()).toMatchObject({ k1: 'a', k6: 'f', lower: 2, upper: 8 });
    expect(inactiveCtx.get('controller').getState().deprecatedMode).toBeUndefined();

    await session.thread.switch({ threadId: thread.id });
    expect(session.state.get()).toMatchObject({ k1: 'a', k6: 'f', lower: 2, upper: 8 });
    expect(session.state.get().deprecatedMode).toBeUndefined();
  });

  it('preserves explicit Auto OM selection clears even when initialState sets concrete OM models', async () => {
    type AutoOmState = {
      observerModelSelection?: string;
      observerModelId?: string;
      reflectorModelSelection?: string;
      reflectorModelId?: string;
    };
    const autoOmSchema = z
      .object({
        observerModelSelection: z.string().optional(),
        observerModelId: z.string().optional(),
        reflectorModelSelection: z.string().optional(),
        reflectorModelId: z.string().optional(),
      })
      .refine(v => v.observerModelSelection !== 'auto' || v.observerModelId === undefined, {
        message: 'auto observer selection must clear observerModelId',
      })
      .refine(v => v.reflectorModelSelection !== 'auto' || v.reflectorModelId === undefined, {
        message: 'auto reflector selection must clear reflectorModelId',
      });

    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({
      id: 'auto-om-agent',
      name: 'Auto OM Agent',
      instructions: 'Test',
      model: new MastraLanguageModelV2Mock({ doStream: async () => ({ stream: new ReadableStream() }) }),
      memory,
    });
    const controller = new AgentController<AutoOmState>({
      id: 'auto-om-controller',
      resourceId: 'res-auto-om',
      storage,
      initialState: {
        observerModelSelection: 'openai/gpt-4o',
        observerModelId: 'openai/gpt-4o',
        reflectorModelSelection: 'openai/gpt-4o',
        reflectorModelId: 'openai/gpt-4o',
      },
      stateSchema: autoOmSchema,
      memory,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    await controller.init();
    const session = await controller.createSession({ id: 'auto-1', ownerId: 'owner-1', createInitialThread: false });
    const autoThread = await session.thread.create();
    await session.state.set({
      observerModelSelection: 'auto',
      observerModelId: undefined,
      reflectorModelSelection: 'auto',
      reflectorModelId: undefined,
    });
    expect(session.state.get().observerModelSelection).toBe('auto');
    expect(session.state.get().observerModelId).toBeUndefined();

    // Switch away (restoring concrete initialState), check inactive view, then switch back.
    await session.thread.create();
    expect(session.state.get().observerModelId).toBe('openai/gpt-4o');

    const inactiveCtx = await (controller as any).buildRequestContext(session, undefined, {
      threadId: autoThread.id,
      resourceId: 'res-auto-om',
    });
    const inactiveState = (inactiveCtx.get('controller') as AgentControllerRequestContext<AutoOmState>).getState();
    expect(inactiveState.observerModelSelection).toBe('auto');
    expect(inactiveState.observerModelId).toBeUndefined();
    expect(inactiveState.reflectorModelSelection).toBe('auto');
    expect(inactiveState.reflectorModelId).toBeUndefined();

    await session.thread.switch({ threadId: autoThread.id });
    expect(session.state.get().observerModelSelection).toBe('auto');
    expect(session.state.get().observerModelId).toBeUndefined();
    expect(session.state.get().reflectorModelSelection).toBe('auto');
    expect(session.state.get().reflectorModelId).toBeUndefined();
  });
});
