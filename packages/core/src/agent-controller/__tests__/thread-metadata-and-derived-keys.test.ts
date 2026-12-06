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

  it('seeds a declared key from live session state onto the first thread row', async () => {
    const { controller } = createController();
    await controller.init();
    const session = await controller.createSession({ id: 'session-1', ownerId: 'owner-1', createInitialThread: false });

    await session.state.set({ memoryScope: 'thread' });
    const first = await session.thread.create();
    const firstRow = await controller.queryThreadById({ threadId: first.id });
    expect(firstRow?.metadata?.memoryScope).toBe('thread');
    expect(session.state.get().memoryScope).toBe('thread');
  });

  it('keeps declared keys in cloneToCurrentResource() when the caller passes other metadata', async () => {
    const { controller } = createController();
    await controller.init();
    const sourceSession = await controller.createSession({
      id: 'source-session',
      resourceId: 'res-source',
      ownerId: 'owner-1',
      metadata: { memoryScope: 'thread', projectPath: '/repo/source' },
    });
    const targetSession = await controller.createSession({
      id: 'target-session',
      resourceId: 'res-target',
      ownerId: 'owner-1',
      createInitialThread: false,
    });
    const cloned = await targetSession.thread.cloneToCurrentResource({
      threadId: sourceSession.thread.getId()!,
      expectedResourceId: 'res-source',
      expectedProjectPath: '/repo/source',
      metadata: { projectPath: '/repo/target' },
    });
    const clonedRow = await controller.queryThreadById({ threadId: cloned.id });
    expect(clonedRow?.metadata?.memoryScope).toBe('thread');
    expect(clonedRow?.metadata?.projectPath).toBe('/repo/target');
    expect(targetSession.state.get().memoryScope).toBe('thread');
  });
});
