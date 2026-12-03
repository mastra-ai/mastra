import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { Memory } from '@mastra/memory';
import { describe, expect, it, vi } from 'vitest';

import { stateSchema } from '../schema.js';
import {
  attachOMThreadStatePersistence,
  attachThreadMemoryScopePersistence,
  restoreOMThreadStateForCurrentThread,
  stampStartupThreadMemoryScope,
  withThreadMemoryScope,
} from './thread-caveman-state.js';
import type { MemoryScope, PendingMemoryScopeWrites, ReadThreadMetadata } from './thread-caveman-state.js';

function createSession({
  currentThreadId = 'thread-1',
  metadata,
  state = {},
  onListThreads,
}: {
  currentThreadId?: string | undefined;
  metadata?: Record<string, unknown>;
  state?: Record<string, unknown>;
  onListThreads?: () => void;
}) {
  let activeThreadId: string | undefined = currentThreadId;
  const setState = vi.fn(async (nextState: Record<string, unknown>) => {
    Object.assign(state, nextState);
  });
  let eventHandler: ((event: any) => void) | undefined;
  const session = {
    state: {
      get: vi.fn(() => state),
      set: setState,
    },
    thread: {
      getId: vi.fn(() => activeThreadId),
      list: vi.fn(async () => {
        onListThreads?.();
        return [{ id: 'thread-1', metadata }];
      }),
      setSetting: vi.fn(async () => {}),
    },
    subscribe: vi.fn((handler: (event: any) => void) => {
      eventHandler = handler;
      return () => {
        eventHandler = undefined;
      };
    }),
    emit: (event: any) => eventHandler?.(event),
    switchCurrentThread: (threadId: string | undefined) => {
      activeThreadId = threadId;
    },
  };

  return session;
}

describe('restoreOMThreadStateForCurrentThread', () => {
  it('mirrors persisted caveman metadata into controller state for the current thread', async () => {
    const session = createSession({ metadata: { cavemanObservations: true }, state: { cavemanObservations: false } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.thread.list).toHaveBeenCalledWith({ allResources: true });
    expect(session.state.set).toHaveBeenCalledWith({ cavemanObservations: true });
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('mirrors persisted false caveman metadata into controller state for the current thread', async () => {
    const session = createSession({ metadata: { cavemanObservations: false }, state: { cavemanObservations: true } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.thread.list).toHaveBeenCalledWith({ allResources: true });
    expect(session.state.set).toHaveBeenCalledWith({ cavemanObservations: false });
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('seeds missing thread metadata from the current controller state', async () => {
    const session = createSession({ metadata: {}, state: { cavemanObservations: true } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).toHaveBeenCalledWith({ key: 'cavemanObservations', value: true });
  });

  it('seeds missing thread metadata from false current controller state', async () => {
    const session = createSession({ metadata: {}, state: { cavemanObservations: false } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).toHaveBeenCalledWith({ key: 'cavemanObservations', value: false });
  });

  it('does nothing when there is no current thread', async () => {
    const session = createSession({ currentThreadId: '', metadata: { cavemanObservations: true } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.thread.list).not.toHaveBeenCalled();
    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('does not apply stale persisted metadata after the current thread changes', async () => {
    const session = createSession({
      metadata: { cavemanObservations: true },
      state: { cavemanObservations: false },
      onListThreads: () => session.switchCurrentThread('thread-2'),
    });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('does not seed stale metadata after the current thread changes', async () => {
    const session = createSession({
      metadata: {},
      state: { cavemanObservations: true },
      onListThreads: () => session.switchCurrentThread('thread-2'),
    });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('mirrors persisted observeAttachments metadata into controller state', async () => {
    const session = createSession({ metadata: { observeAttachments: 'auto' }, state: { observeAttachments: true } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).toHaveBeenCalledWith({ observeAttachments: 'auto' });
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('seeds missing observeAttachments metadata from current controller state', async () => {
    const session = createSession({ metadata: {}, state: { observeAttachments: false } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).toHaveBeenCalledWith({ key: 'observeAttachments', value: false });
  });

  it('mirrors persisted sandboxAllowedPaths metadata into controller state', async () => {
    const session = createSession({
      metadata: { sandboxAllowedPaths: ['/outside/project'] },
      state: { sandboxAllowedPaths: [] },
    });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).toHaveBeenCalledWith({ sandboxAllowedPaths: ['/outside/project'] });
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('clears sandboxAllowedPaths when the current thread has no sandbox metadata', async () => {
    const session = createSession({ metadata: {}, state: { sandboxAllowedPaths: ['/outside/project'] } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).toHaveBeenCalledWith({ sandboxAllowedPaths: [] });
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('does not update sandboxAllowedPaths when missing metadata already matches the cleared state', async () => {
    const session = createSession({ metadata: {}, state: { sandboxAllowedPaths: [] } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).not.toHaveBeenCalled();
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });

  it('persists sandboxAllowedPaths state changes back to the current thread', async () => {
    const session = createSession({ metadata: {}, state: { sandboxAllowedPaths: ['/outside/project'] } });
    attachOMThreadStatePersistence(session as never);

    session.emit({
      type: 'state_changed',
      state: { sandboxAllowedPaths: ['/outside/project'] },
      changedKeys: ['sandboxAllowedPaths'],
    });

    expect(session.thread.setSetting).toHaveBeenCalledWith({
      key: 'sandboxAllowedPaths',
      value: ['/outside/project'],
    });
  });

  it('clears memoryScope to resource when an older thread has no memoryScope metadata', async () => {
    const session = createSession({ metadata: {}, state: { memoryScope: 'thread' } });

    await restoreOMThreadStateForCurrentThread(session as never);

    expect(session.state.set).toHaveBeenCalledWith({ memoryScope: 'resource' });
    expect(session.thread.setSetting).not.toHaveBeenCalled();
  });
});

describe('withThreadMemoryScope', () => {
  function runResolve(
    threadId: string,
    readMetadata: ReadThreadMetadata,
    initialState: Record<string, unknown> = {},
    pendingWrites?: PendingMemoryScopeWrites,
  ) {
    const requestContext = new RequestContext();
    requestContext.set('controller', {
      threadId,
      state: initialState,
      getState: () => initialState,
    });
    return withThreadMemoryScope(
      ({ requestContext: nextContext }) =>
        (nextContext.get('controller') as { getState: () => Record<string, unknown> }).getState().memoryScope,
      readMetadata,
      pendingWrites,
    )({ requestContext });
  }

  it('hydrates isolated and shared scopes from storage, leaving older threads shared', async () => {
    const stored: Record<string, Record<string, unknown>> = {
      isolated: { memoryScope: 'thread' },
      shared: { memoryScope: 'resource' },
      legacy: {},
    };
    const read: ReadThreadMetadata = async id => stored[id];

    expect(await runResolve('isolated', read, { memoryScope: 'resource' })).toBe('thread');
    expect(await runResolve('shared', read, { memoryScope: 'thread' })).toBe('resource');
    expect(await runResolve('legacy', read, { memoryScope: 'thread' })).toBe('resource');
  });

  it('follows clone and forkedSubagent ancestor links to the stamped scope', async () => {
    const stored: Record<string, Record<string, unknown>> = {
      parent: { memoryScope: 'thread' },
      fork: { forkedSubagent: true, parentThreadId: 'parent' },
      cloneOfFork: { clone: { sourceThreadId: 'fork' } },
    };
    const read: ReadThreadMetadata = async id => stored[id];

    expect(await runResolve('fork', read)).toBe('thread');
    expect(await runResolve('cloneOfFork', read)).toBe('thread');
  });

  it('fails closed when storage cannot be read instead of falling back to shared memory', async () => {
    const unreadable: ReadThreadMetadata = async () => {
      throw new Error('storage down');
    };
    await expect(runResolve('unreadable', unreadable)).rejects.toThrow('storage down');
  });
});

describe('isolated thread scope on a real controller', () => {
  async function createStoredController(newThreadMemoryScope: () => MemoryScope) {
    const storage = new InMemoryStore();
    const pendingWrites: PendingMemoryScopeWrites = new Map();
    const readMetadata: ReadThreadMetadata = async threadId => {
      const thread = await controller.queryThreadById({ threadId });
      return thread ? (thread.metadata ?? {}) : undefined;
    };
    const memory = new Memory({ storage });
    const resourceId = `memory-scope-${Date.now()}-${Math.random()}`;
    const agent = new Agent({
      id: 'code-agent',
      name: 'memory-scope-test',
      instructions: 'memory scope test',
      model: createMockModel({ mockText: 'ok' }),
      memory: withThreadMemoryScope(() => memory, readMetadata, pendingWrites),
    });
    const controller = new AgentController({
      id: 'memory-scope-controller',
      resourceId,
      storage,
      stateSchema,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    } as never);
    await controller.init();
    const startedAt = new Date();
    controller.onSessionCreated(session => {
      attachThreadMemoryScopePersistence(session as never, { newThreadMemoryScope, pendingWrites });
    });
    controller.onSessionCreated(
      async session => {
        await stampStartupThreadMemoryScope(session as never, startedAt, { newThreadMemoryScope, pendingWrites });
      },
      { blocking: true },
    );
    const session = await controller.createSession({ id: 'memory-scope-session', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(session as never, pendingWrites);
    await restoreOMThreadStateForCurrentThread(session as never, pendingWrites);
    return { controller, session, storage, readMetadata, pendingWrites, resourceId };
  }

  function resolveScopeFor(
    threadId: string,
    readMetadata: ReadThreadMetadata,
    pendingWrites?: PendingMemoryScopeWrites,
    state: Record<string, unknown> = {},
  ) {
    const requestContext = new RequestContext();
    requestContext.set('controller', { threadId, state, getState: () => state });
    return withThreadMemoryScope(
      ({ requestContext: nextContext }) =>
        (nextContext.get('controller') as { getState: () => Record<string, unknown> }).getState().memoryScope,
      readMetadata,
      pendingWrites,
    )({ requestContext });
  }

  it('gives a new thread isolated memory, keeps it after the setting turns off, and survives restart', async () => {
    let setting: MemoryScope = 'thread';
    const { session, readMetadata, pendingWrites } = await createStoredController(() => setting);
    const isolated = await session.thread.create();

    expect(await resolveScopeFor(isolated.id, readMetadata, pendingWrites)).toBe('thread');
    expect((await readMetadata(isolated.id))?.memoryScope).toBe('thread');

    setting = 'resource';
    const shared = await session.thread.create();

    expect(await resolveScopeFor(shared.id, readMetadata, pendingWrites)).toBe('resource');
    // Simulating a restart: empty session state and fresh controller still read the stored isolated scope.
    expect(await resolveScopeFor(isolated.id, readMetadata, new Map(), {})).toBe('thread');
  }, 30_000);

  it('keeps a clone (including a clone of an isolated fork) on its source scope even after the source is deleted', async () => {
    let setting: MemoryScope = 'thread';
    const { session, storage, readMetadata, pendingWrites } = await createStoredController(() => setting);
    const source = await session.thread.create();
    expect(await resolveScopeFor(source.id, readMetadata, pendingWrites)).toBe('thread');

    // Simulate a forked subagent thread whose metadata only carries parentThreadId (no direct memoryScope).
    const memoryStore = await storage.getStore('memory');
    await memoryStore!.saveThread({
      thread: {
        id: 'forked-child',
        resourceId: session.identity.getResourceId(),
        title: 'Fork',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: { forkedSubagent: true, parentThreadId: source.id },
      },
    });

    setting = 'resource';
    const cloneOfFork = await session.thread.clone({ sourceThreadId: 'forked-child' });
    expect(await resolveScopeFor(cloneOfFork.id, readMetadata, pendingWrites)).toBe('thread');
    expect((await readMetadata(cloneOfFork.id))?.memoryScope).toBe('thread');

    const sharedSource = await session.thread.create();
    const sharedClone = await session.thread.clone({ sourceThreadId: sharedSource.id });
    expect(await resolveScopeFor(sharedClone.id, readMetadata, pendingWrites)).toBe('resource');

    await session.thread.delete({ threadId: sharedSource.id });
    setting = 'thread';
    await session.thread.create({ id: sharedSource.id });
    expect(await resolveScopeFor(sharedSource.id, readMetadata, pendingWrites)).toBe('thread');
    expect(await resolveScopeFor(sharedClone.id, readMetadata, pendingWrites)).toBe('resource');
  }, 30_000);

  it('stamps a fresh startup thread inside createSession and keeps a shared startup thread shared when resumed after isolation turns on', async () => {
    const isolated = await createStoredController(() => 'thread');
    const startupId = isolated.session.thread.getId()!;
    expect(isolated.session.state.get().memoryScope).toBe('thread');
    expect((await isolated.readMetadata(startupId))?.memoryScope).toBe('thread');
    expect(await resolveScopeFor(startupId, isolated.readMetadata, isolated.pendingWrites)).toBe('thread');

    // A shared startup thread resumed through a new session on the same controller stays shared
    // even after isolation is turned on.
    let setting: MemoryScope = 'resource';
    const shared = await createStoredController(() => setting);
    const sharedStartupId = shared.session.thread.getId()!;
    expect((await shared.readMetadata(sharedStartupId))?.memoryScope).toBe('resource');

    setting = 'thread';
    const resumedSession = await shared.controller.createSession({
      id: 'memory-scope-session-2',
      ownerId: 'owner',
      resourceId: shared.resourceId,
      threadId: sharedStartupId,
    });
    expect(resumedSession.thread.getId()).toBe(sharedStartupId);
    expect((await shared.readMetadata(sharedStartupId))?.memoryScope).toBe('resource');
    expect(await resolveScopeFor(sharedStartupId, shared.readMetadata, shared.pendingWrites)).toBe('resource');
    // Subsequent threads created directly on that SDK session (without wireSessionConcerns) still get isolated.
    const nextThread = await resumedSession.thread.create();
    expect(await resolveScopeFor(nextThread.id, shared.readMetadata, shared.pendingWrites)).toBe('thread');
  }, 30_000);

  it('does not stamp the wrong thread on a rapid switch after creating an isolated thread', async () => {
    let setting: MemoryScope = 'resource';
    const { session, storage, readMetadata, pendingWrites } = await createStoredController(() => setting);
    const memoryStore = await storage.getStore('memory');
    await memoryStore!.saveThread({
      thread: {
        id: 'legacy-thread',
        resourceId: session.identity.getResourceId(),
        title: 'Legacy',
        createdAt: new Date(0),
        updatedAt: new Date(0),
        metadata: {},
      },
    });

    setting = 'thread';
    const created = await session.thread.create();
    await session.thread.switch({ threadId: 'legacy-thread' });

    expect(await resolveScopeFor(created.id, readMetadata, pendingWrites)).toBe('thread');
    expect((await readMetadata(created.id))?.memoryScope).toBe('thread');
    expect((await readMetadata('legacy-thread'))?.memoryScope).toBeUndefined();
    expect(await resolveScopeFor('legacy-thread', readMetadata, pendingWrites)).toBe('resource');
  }, 30_000);

  it('fails closed when storage rejects stamping a new isolated thread, and keeps its creation scope on retry even if the setting turns off', async () => {
    let setting: MemoryScope = 'thread';
    const { session, storage, readMetadata, pendingWrites } = await createStoredController(() => setting);
    const memoryStore = (await storage.getStore('memory'))!;
    let failWrites = true;
    const originalSaveThread = memoryStore.saveThread.bind(memoryStore);
    vi.spyOn(memoryStore, 'saveThread').mockImplementation(async args => {
      if (failWrites && args.thread.metadata && 'memoryScope' in args.thread.metadata) {
        throw new Error('storage write failed');
      }
      return originalSaveThread(args);
    });

    // Both initial subscription during create() and a subsequent memory resolve fail closed while writes fail.
    await expect(session.thread.create({ id: 'failed-stamp' })).rejects.toThrow('storage write failed');
    await expect(resolveScopeFor('failed-stamp', readMetadata, pendingWrites)).rejects.toThrow('storage write failed');
    // Turning isolation off before storage recovers must not downgrade the retry to shared memory.
    setting = 'resource';
    failWrites = false;
    expect(await resolveScopeFor('failed-stamp', readMetadata, pendingWrites)).toBe('thread');
    expect((await readMetadata('failed-stamp'))?.memoryScope).toBe('thread');
  }, 30_000);

  it('keeps two controllers apart when their threads share an id', async () => {
    const isolated = await createStoredController(() => 'thread');
    const shared = await createStoredController(() => 'resource');

    await isolated.session.thread.create({ id: 'main' });
    await shared.session.thread.create({ id: 'main' });

    expect(await resolveScopeFor('main', isolated.readMetadata, isolated.pendingWrites)).toBe('thread');
    expect(await resolveScopeFor('main', shared.readMetadata, shared.pendingWrites)).toBe('resource');
  }, 30_000);
});
