import { describe, expect, it, vi } from 'vitest';

import {
  applyRecallScopeToStartupThread,
  attachOMThreadStatePersistence,
  getThreadRecallScope,
  restoreOMThreadStateForCurrentThread,
  withThreadRecallScope,
} from './thread-caveman-state.js';
import type { ReadThreadMetadata } from './thread-caveman-state.js';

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
    };
    return { session, threads };
  }

  function runOn(
    threadId: string,
    metadata: Record<string, unknown> = {},
    readMetadata: ReadThreadMetadata = async id => (id === threadId ? metadata : undefined),
  ) {
    return withThreadRecallScope(
      () => getThreadRecallScope(threadId),
      readMetadata,
    )({
      requestContext: { get: (key: string) => (key === 'controller' ? { threadId } : undefined) } as never,
    });
  }

  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  it("registers a new thread's scope before thread_created returns and writes it to the thread", async () => {
    const { session, threads } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { newThreadRecallScope: () => 'thread' });

    session.create({ id: 'new-isolated', createdAt: new Date() });

    expect(getThreadRecallScope('new-isolated')).toBe('thread');
    await flush();
    expect(threads.find(t => t.id === 'new-isolated')?.metadata).toEqual({ recallScope: 'thread' });
  });

  it('keeps each thread on the scope it was created with after the setting changes', async () => {
    let setting: 'thread' | 'resource' = 'thread';
    const { session } = createScopeSession([]);
    attachOMThreadStatePersistence(session as never, { newThreadRecallScope: () => setting });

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
    attachOMThreadStatePersistence(session as never, { newThreadRecallScope: () => 'resource' });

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
    expect(getThreadRecallScope('unreadable')).toBeUndefined();
    expect(await runOn('unreadable', { recallScope: 'thread' })).toBe('thread');
  });

  it('resolves a clone from storage when its source lookup failed at creation', async () => {
    const { session } = createScopeSession([]);
    session.thread.getById.mockRejectedValueOnce(new Error('storage down'));
    attachOMThreadStatePersistence(session as never, { newThreadRecallScope: () => 'resource' });

    session.create({
      id: 'clone-retry',
      createdAt: new Date(),
      metadata: { clone: { sourceThreadId: 'clone-retry-source' } },
    });
    await flush();

    expect(getThreadRecallScope('clone-retry')).toBeUndefined();
    const stored: Record<string, Record<string, unknown>> = {
      'clone-retry': { clone: { sourceThreadId: 'clone-retry-source' } },
      'clone-retry-source': { recallScope: 'thread' },
    };
    expect(await runOn('clone-retry', {}, async id => stored[id])).toBe('thread');
  });

  it('applies the setting to a thread created at startup and leaves an older one alone', async () => {
    const startedAt = new Date(1_000);
    const fresh = createScopeSession([{ id: 'startup-fresh', createdAt: new Date(2_000) }]);
    await applyRecallScopeToStartupThread(fresh.session as never, startedAt, { newThreadRecallScope: () => 'thread' });
    expect(getThreadRecallScope('startup-fresh')).toBe('thread');
    expect(fresh.threads[0]?.metadata).toEqual({ recallScope: 'thread' });

    const resumed = createScopeSession([{ id: 'startup-resumed', createdAt: new Date(0) }]);
    await applyRecallScopeToStartupThread(resumed.session as never, startedAt, {
      newThreadRecallScope: () => 'thread',
    });
    expect(getThreadRecallScope('startup-resumed')).toBeUndefined();
    expect(resumed.session.thread.setSettingOn).not.toHaveBeenCalled();
  });
});
