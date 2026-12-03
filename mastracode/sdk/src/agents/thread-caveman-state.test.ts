import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryStore } from '@mastra/core/storage';
import { createMockModel } from '@mastra/core/test-utils/llm-mock';
import { Memory } from '@mastra/memory';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyRecallScopeToStartupThread,
  attachOMThreadStatePersistence,
  createThreadRecallScopes,
  getThreadRecallScope,
  restoreOMThreadStateForCurrentThread,
  withThreadRecallScope,
} from './thread-caveman-state.js';
import type { ReadThreadMetadata, RecallScope, ThreadRecallScopes } from './thread-caveman-state.js';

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
});

describe('thread recall scope', () => {
  let recallScopes: ThreadRecallScopes;
  beforeEach(() => {
    recallScopes = createThreadRecallScopes();
  });

  type Thread = { id: string; createdAt: Date; metadata?: Record<string, unknown> };

  function createScopeSession(threads: Thread[], currentThreadId: string | null = threads[0]?.id ?? null) {
    let activeThreadId = currentThreadId;
    let eventHandler: ((event: any) => void) | undefined;
    const session = {
      state: { get: vi.fn(() => ({})), set: vi.fn(async () => {}) },
      thread: {
        getId: vi.fn(() => activeThreadId),
        getById: vi.fn(async ({ threadId }: { threadId: string }) => threads.find(t => t.id === threadId) ?? null),
        list: vi.fn(async () => threads),
        setSetting: vi.fn(async () => {}),
        setSettingOn: vi.fn(async ({ threadId, key, value }: { threadId: string; key: string; value: unknown }) => {
          const thread = threads.find(t => t.id === threadId)!;
          thread.metadata = { ...thread.metadata, [key]: value };
        }),
      },
      subscribe: vi.fn((handler: (event: any) => void) => {
        eventHandler = handler;
        return () => {};
      }),
      create: (thread: Thread) => {
        threads.push(thread);
        activeThreadId = thread.id;
        eventHandler?.({ type: 'thread_created', thread });
      },
      delete: (threadId: string) => {
        const index = threads.findIndex(t => t.id === threadId);
        if (index >= 0) threads.splice(index, 1);
        eventHandler?.({ type: 'thread_deleted', threadId });
      },
    };
    return { session, threads };
  }

  function runOn(
    threadId: string,
    metadata: Record<string, unknown> = {},
    readMetadata: ReadThreadMetadata = async id => (id === threadId ? metadata : undefined),
  ) {
    return withThreadRecallScope(
      () => getThreadRecallScope(recallScopes, threadId),
      readMetadata,
      recallScopes,
    )({
      requestContext: { get: (key: string) => (key === 'controller' ? { threadId } : undefined) } as never,
    });
  }

  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  it("registers a new thread's scope before thread_created returns and writes it to the thread", async () => {
    const { session, threads } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => 'thread' });

    session.create({ id: 'new-isolated', createdAt: new Date() });

    expect(getThreadRecallScope(recallScopes, 'new-isolated')).toBe('thread');
    await flush();
    expect(threads.find(t => t.id === 'new-isolated')?.metadata).toEqual({ recallScope: 'thread' });
  });

  it('keeps each thread on the scope it was created with after the setting changes', async () => {
    let setting: 'thread' | 'resource' = 'thread';
    const { session } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => setting });

    session.create({ id: 'kept-isolated', createdAt: new Date() });
    setting = 'resource';
    session.create({ id: 'kept-shared', createdAt: new Date() });
    await flush();

    expect(await runOn('kept-isolated')).toBe('thread');
    expect(await runOn('kept-shared')).toBe('resource');
  });

  it("gives a clone its source thread's scope before the clone's first run", async () => {
    const { session, threads } = createScopeSession([
      { id: 'clone-source', createdAt: new Date(0), metadata: { recallScope: 'thread' } },
    ]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => 'resource' });

    session.create({
      id: 'clone-copy',
      createdAt: new Date(),
      metadata: { clone: { sourceThreadId: 'clone-source' } },
    });

    expect(await runOn('clone-copy')).toBe('thread');
    await flush();
    expect(threads.find(t => t.id === 'clone-copy')?.metadata?.recallScope).toBe('thread');
  });

  it("loads a thread's scope from its metadata, and shares memory when it has none", async () => {
    expect(await runOn('resumed-isolated', { recallScope: 'thread' })).toBe('thread');
    expect(await runOn('resumed-legacy')).toBe('resource');
  });

  it("gives a forked subagent's thread its parent's scope", async () => {
    expect(await runOn('fork-parent', { recallScope: 'thread' })).toBe('thread');
    expect(await runOn('fork-child', { forkedSubagent: true, parentThreadId: 'fork-parent' })).toBe('thread');
  });

  it("reads a forked subagent's parent scope from storage when the parent isn't loaded", async () => {
    const stored: Record<string, Record<string, unknown>> = {
      'stored-parent': { recallScope: 'thread' },
      'stored-fork': {
        forkedSubagent: true,
        parentThreadId: 'stored-parent',
        clone: { sourceThreadId: 'stored-parent' },
      },
    };
    expect(await runOn('stored-fork', {}, async id => stored[id])).toBe('thread');
  });

  it('fails the run instead of sharing memory when storage cannot be read, and retries on the next run', async () => {
    const unreadable: ReadThreadMetadata = async () => {
      throw new Error('storage down');
    };
    await expect(runOn('unreadable', {}, unreadable)).rejects.toThrow('storage down');
    expect(getThreadRecallScope(recallScopes, 'unreadable')).toBeUndefined();
    expect(await runOn('unreadable', { recallScope: 'thread' })).toBe('thread');
  });

  it('applies the setting to a thread created at startup and leaves an older one alone', async () => {
    const startedAt = new Date(1_000);
    const fresh = createScopeSession([{ id: 'startup-fresh', createdAt: new Date(2_000) }]);
    await applyRecallScopeToStartupThread(fresh.session as never, startedAt, {
      recallScopes,
      newThreadRecallScope: () => 'thread',
    });
    expect(getThreadRecallScope(recallScopes, 'startup-fresh')).toBe('thread');
    expect(fresh.threads[0]?.metadata).toEqual({ recallScope: 'thread' });

    const resumed = createScopeSession([{ id: 'startup-resumed', createdAt: new Date(0) }]);
    await applyRecallScopeToStartupThread(resumed.session as never, startedAt, {
      recallScopes,
      newThreadRecallScope: () => 'thread',
    });
    expect(getThreadRecallScope(recallScopes, 'startup-resumed')).toBeUndefined();
    expect(resumed.session.thread.setSettingOn).not.toHaveBeenCalled();
  });

  it('leaves a thread this controller already scoped alone when a new session resumes it', async () => {
    let setting: RecallScope = 'resource';
    const { session, threads } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => setting });
    session.create({ id: 'resumed-shared', createdAt: new Date() });
    await flush();
    setting = 'thread';

    await applyRecallScopeToStartupThread(session as never, new Date(0), {
      recallScopes,
      newThreadRecallScope: () => setting,
    });

    expect(getThreadRecallScope(recallScopes, 'resumed-shared')).toBe('resource');
    expect(threads[0]?.metadata?.recallScope).toBeUndefined();
    expect(session.thread.setSettingOn).not.toHaveBeenCalled();
  });

  it('isolates a startup thread it cannot read when new threads are isolated', async () => {
    const { session } = createScopeSession([{ id: 'startup-unreadable', createdAt: new Date() }]);
    session.thread.getById.mockRejectedValueOnce(new Error('storage down'));

    await expect(
      applyRecallScopeToStartupThread(session as never, new Date(0), {
        recallScopes,
        newThreadRecallScope: () => 'thread',
      }),
    ).rejects.toThrow('storage down');

    expect(await runOn('startup-unreadable')).toBe('thread');
  });

  it("keeps a thread's scope read when another thread is deleted meanwhile", async () => {
    const { session } = createScopeSession([{ id: 'other-thread', createdAt: new Date(0) }]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => 'resource' });
    let finishRead: () => void = () => {};
    const heldRead = new Promise<void>(resolve => (finishRead = resolve));
    const run = runOn('kept-thread', {}, async () => {
      await heldRead;
      return { recallScope: 'thread' };
    });

    session.delete('other-thread');
    finishRead();

    expect(await run).toBe('thread');
    expect(getThreadRecallScope(recallScopes, 'kept-thread')).toBe('thread');
  });

  it("doesn't let a run that started reading before a clone existed override the clone's scope", async () => {
    const { session, threads } = createScopeSession([
      { id: 'late-source', createdAt: new Date(0), metadata: { recallScope: 'thread' } },
    ]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => 'resource' });
    let finishRead: () => void = () => {};
    const heldRead = new Promise<void>(resolve => (finishRead = resolve));
    const run = runOn('late-clone', {}, async () => {
      await heldRead;
      return undefined; // the clone didn't exist when this run read it
    });

    // Hold the clone's read of its source, so the run finishes its own read first.
    let finishSourceRead: () => void = () => {};
    const heldSourceRead = new Promise<void>(resolve => (finishSourceRead = resolve));
    const getById = session.thread.getById.getMockImplementation()!;
    session.thread.getById.mockImplementationOnce(async args => {
      await heldSourceRead;
      return getById(args);
    });
    session.create({ id: 'late-clone', createdAt: new Date(), metadata: { clone: { sourceThreadId: 'late-source' } } });
    finishRead();
    await flush();
    finishSourceRead();
    expect(await run).toBe('thread');
    await flush();

    expect(getThreadRecallScope(recallScopes, 'late-clone')).toBe('thread');
    expect(threads.find(t => t.id === 'late-clone')?.metadata?.recallScope).toBe('thread');
  });

  it("doesn't cache a scope read that started before a clone's source lookup failed", async () => {
    const { session } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => 'resource' });
    session.thread.getById.mockRejectedValueOnce(new Error('storage down'));
    let finishRead: () => void = () => {};
    const heldRead = new Promise<void>(resolve => (finishRead = resolve));
    const run = runOn('failed-clone', {}, async () => {
      await heldRead;
      return undefined; // read before the clone existed
    });

    session.create({ id: 'failed-clone', createdAt: new Date(), metadata: { clone: { sourceThreadId: 'gone' } } });
    await flush();
    finishRead();
    await run;

    expect(recallScopes.has('failed-clone')).toBe(false);
  });

  it("doesn't cache the scope of a thread deleted while a run read it", async () => {
    const { session } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope: () => 'resource' });
    let finishRead: () => void = () => {};
    const heldRead = new Promise<void>(resolve => (finishRead = resolve));
    const run = runOn('deleted-mid-read', {}, async () => {
      await heldRead;
      return { recallScope: 'thread' };
    });

    session.delete('deleted-mid-read');
    finishRead();
    await run;

    expect(recallScopes.has('deleted-mid-read')).toBe(false);
  });
});

describe('isolated thread scope on a real controller', () => {
  /**
   * A controller on a real in-memory store whose agent memory goes through withThreadRecallScope,
   * so creating a thread resolves memory the way Mastra Code does.
   */
  async function createStoredController(newThreadRecallScope: () => RecallScope) {
    const storage = new InMemoryStore();
    const recallScopes = createThreadRecallScopes();
    const readMetadata: ReadThreadMetadata = async threadId => {
      const thread = await controller.queryThreadById({ threadId });
      return thread ? (thread.metadata ?? {}) : undefined;
    };
    const memory = new Memory({ storage });
    const resourceId = `recall-scope-${Date.now()}`;
    const agent = new Agent({
      id: 'code-agent',
      name: 'recall-scope-test',
      instructions: 'recall scope test',
      model: createMockModel({ mockText: 'ok' }),
      memory: withThreadRecallScope(() => memory, readMetadata, recallScopes),
    });
    const controller = new AgentController({
      id: 'recall-scope-controller',
      resourceId,
      storage,
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    } as never);
    await controller.init();
    const session = await controller.createSession({ id: 'recall-scope-session', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(session as never, { recallScopes, newThreadRecallScope });
    return { session, readMetadata, recallScopes };
  }

  /** Resolves memory for a run on the thread and reports the scope memory saw. */
  function startRun(recallScopes: ThreadRecallScopes, threadId: string, readMetadata: ReadThreadMetadata) {
    return withThreadRecallScope(
      () => getThreadRecallScope(recallScopes, threadId),
      readMetadata,
      recallScopes,
    )({
      requestContext: { get: (key: string) => (key === 'controller' ? { threadId } : undefined) } as never,
    });
  }

  it('stores a new isolated thread scope, so a restarted process reads it back', async () => {
    const { session, readMetadata, recallScopes } = await createStoredController(() => 'thread');
    const thread = await session.thread.create();

    expect(await startRun(recallScopes, thread.id, readMetadata)).toBe('thread');
    await vi.waitFor(async () => expect((await readMetadata(thread.id))?.recallScope).toBe('thread'));
    // A restarted process starts with no loaded scopes and reads the thread's from storage.
    expect(await startRun(createThreadRecallScopes(), thread.id, readMetadata)).toBe('thread');
  }, 30_000);

  it('keeps a clone of an isolated thread isolated after a restart', async () => {
    let setting: RecallScope = 'thread';
    const { session, readMetadata, recallScopes } = await createStoredController(() => setting);
    const source = await session.thread.create();
    await vi.waitFor(async () => expect((await readMetadata(source.id))?.recallScope).toBe('thread'));
    setting = 'resource';

    const clone = await session.thread.clone({ sourceThreadId: source.id });

    expect(await startRun(recallScopes, clone.id, readMetadata)).toBe('thread');
    await vi.waitFor(async () => expect((await readMetadata(clone.id))?.recallScope).toBe('thread'));
    expect(await startRun(createThreadRecallScopes(), clone.id, readMetadata)).toBe('thread');
  }, 30_000);

  it('writes nothing for a new thread that shares memory', async () => {
    const { session, readMetadata, recallScopes } = await createStoredController(() => 'resource');
    const thread = await session.thread.create();

    expect(await startRun(recallScopes, thread.id, readMetadata)).toBe('resource');
    expect((await readMetadata(thread.id))?.recallScope).toBeUndefined();
    expect(await startRun(createThreadRecallScopes(), thread.id, readMetadata)).toBe('resource');
  }, 30_000);

  it("keeps a shared clone shared after its source is deleted and an isolated thread reuses the source's id", async () => {
    let setting: RecallScope = 'resource';
    const { session, readMetadata } = await createStoredController(() => setting);
    const source = await session.thread.create();
    const clone = await session.thread.clone({ sourceThreadId: source.id });
    await vi.waitFor(async () => expect((await readMetadata(clone.id))?.recallScope).toBe('resource'));

    await session.thread.delete({ threadId: source.id });
    setting = 'thread';
    await session.thread.create({ id: source.id });
    await vi.waitFor(async () => expect((await readMetadata(source.id))?.recallScope).toBe('thread'));

    expect(await startRun(createThreadRecallScopes(), clone.id, readMetadata)).toBe('resource');
  }, 30_000);

  it('keeps the scopes of two controllers apart when their threads share an id', async () => {
    const isolated = await createStoredController(() => 'thread');
    const shared = await createStoredController(() => 'resource');

    await isolated.session.thread.create({ id: 'main' });
    await shared.session.thread.create({ id: 'main' });

    expect(await startRun(isolated.recallScopes, 'main', isolated.readMetadata)).toBe('thread');
    expect(await startRun(shared.recallScopes, 'main', shared.readMetadata)).toBe('resource');
  }, 30_000);
});
