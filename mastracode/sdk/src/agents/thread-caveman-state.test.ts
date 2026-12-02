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
});

describe('isolated thread scope on a real controller', () => {
  /**
   * A controller on a real in-memory store whose agent memory goes through withThreadRecallScope,
   * so creating a thread resolves memory the way Mastra Code does. Thread saves that carry a recall
   * scope fail while `faults.failing` is set. Core's setSettingOn swallows storage errors, so the
   * only sign of a lost scope write is the stored row.
   */
  async function createStoredController(newThreadRecallScope: () => RecallScope) {
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    const saveThread = memoryStore.saveThread.bind(memoryStore);
    const faults = { failing: false, scopeWrites: 0 };
    memoryStore.saveThread = async args => {
      if (args.thread.metadata?.recallScope !== undefined) {
        faults.scopeWrites++;
        if (faults.failing) throw new Error('disk full');
      }
      return saveThread(args);
    };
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
    const storedThreadIds = async () => (await session.thread.list()).map(thread => thread.id);
    return { controller, session, faults, readMetadata, recallScopes, storedThreadIds, memoryStore, resourceId };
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

  async function createIsolatedThreadWhileStorageFails() {
    const stored = await createStoredController(() => 'thread');
    const before = await stored.storedThreadIds();
    stored.faults.failing = true;
    // /new during the outage still creates exactly one thread.
    const thread = await stored.session.thread.create();
    expect((await stored.storedThreadIds()).sort()).toEqual([...before, thread.id].sort());
    expect((await stored.readMetadata(thread.id))?.recallScope).toBeUndefined();
    return { ...stored, threadId: thread.id };
  }

  it('keeps a new isolated thread isolated after a restart when its first scope save fails', async () => {
    const { faults, readMetadata, recallScopes, threadId } = await createIsolatedThreadWhileStorageFails();
    faults.failing = false;

    expect(await startRun(recallScopes, threadId, readMetadata)).toBe('thread');
    expect((await readMetadata(threadId))?.recallScope).toBe('thread');
    // A restarted process starts with no loaded scopes and reads the thread's from storage.
    expect(await startRun(createThreadRecallScopes(), threadId, readMetadata)).toBe('thread');
  }, 30_000);

  it('keeps the thread isolated while storage is down and shares one retry between waiting runs', async () => {
    const { faults, readMetadata, recallScopes, threadId } = await createIsolatedThreadWhileStorageFails();

    const writesBefore = faults.scopeWrites;
    const scopes = await Promise.all(Array.from({ length: 6 }, () => startRun(recallScopes, threadId, readMetadata)));
    expect(scopes).toEqual(Array(6).fill('thread'));
    expect(faults.scopeWrites - writesBefore).toBe(1);

    faults.failing = false;
    expect(await startRun(recallScopes, threadId, readMetadata)).toBe('thread');
    expect((await readMetadata(threadId))?.recallScope).toBe('thread');
  }, 30_000);

  it('counts a missing thread row as unsaved and stamps the row once it exists again', async () => {
    const { faults, readMetadata, recallScopes, threadId, memoryStore } = await createIsolatedThreadWhileStorageFails();
    const row = (await memoryStore.getThreadById({ threadId }))!;
    // The row goes missing behind the session's back, then a message save writes it again
    // without a scope.
    await memoryStore.deleteThread({ threadId });
    faults.failing = false;
    expect(await startRun(recallScopes, threadId, readMetadata)).toBe('thread');
    expect(await readMetadata(threadId)).toBeUndefined();

    await memoryStore.saveThread({ thread: row });
    expect(await startRun(recallScopes, threadId, readMetadata)).toBe('thread');
    expect((await readMetadata(threadId))?.recallScope).toBe('thread');
  }, 30_000);

  it("doesn't write a deleted thread's isolated scope onto a new thread that reuses its id", async () => {
    let setting: RecallScope = 'thread';
    const { session, faults, readMetadata, recallScopes } = await createStoredController(() => setting);
    faults.failing = true;
    await session.thread.create({ id: 'reused' });
    await session.thread.delete({ threadId: 'reused' });
    faults.failing = false;

    setting = 'resource';
    await session.thread.create({ id: 'reused' });
    expect(await startRun(recallScopes, 'reused', readMetadata)).toBe('resource');
    expect((await readMetadata('reused'))?.recallScope).toBe('resource');
  }, 30_000);

  it("doesn't retry a deleted thread's isolated scope onto a new thread with its id when the delete happened elsewhere", async () => {
    let setting: RecallScope = 'thread';
    const { session, faults, readMetadata, recallScopes, memoryStore } = await createStoredController(() => setting);
    faults.failing = true;
    await session.thread.create({ id: 'reused-elsewhere' });
    // Another process deletes the thread, so this session sees no thread_deleted event.
    await memoryStore.deleteThread({ threadId: 'reused-elsewhere' });
    faults.failing = false;

    setting = 'resource';
    await session.thread.create({ id: 'reused-elsewhere' });
    expect(await startRun(recallScopes, 'reused-elsewhere', readMetadata)).toBe('resource');
    expect((await readMetadata('reused-elsewhere'))?.recallScope).toBe('resource');
  }, 30_000);

  it("reads a reused thread id's scope from storage after the thread it belonged to was deleted", async () => {
    const { session, readMetadata, recallScopes, memoryStore } = await createStoredController(() => 'thread');
    const thread = await session.thread.create({ id: 'recreated' });
    expect(await startRun(recallScopes, 'recreated', readMetadata)).toBe('thread');
    const row = (await memoryStore.getThreadById({ threadId: thread.id }))!;
    await session.thread.delete({ threadId: thread.id });

    // Another process creates a shared thread with the same id.
    await memoryStore.saveThread({ thread: { ...row, metadata: { ...row.metadata, recallScope: 'resource' } } });
    expect(await startRun(recallScopes, 'recreated', readMetadata)).toBe('resource');
  }, 30_000);

  /**
   * Clones an isolated stored thread in one session while holding the clone's read of its source,
   * and lets `whileHeld` change the clone's id from a second session on the same controller.
   * Sessions on one controller share its recall scopes, as in Mastra Code.
   */
  async function cloneWhileSourceIsHeld(
    whileHeld: (ctx: {
      other: Awaited<ReturnType<AgentController['createSession']>>;
      cloneId: string;
      setSetting: (scope: RecallScope) => void;
    }) => Promise<void>,
  ) {
    let setting: RecallScope = 'thread';
    const stored = await createStoredController(() => setting);
    const { controller, session, recallScopes, memoryStore, resourceId } = stored;
    const other = await controller.createSession({ id: 'recall-scope-other', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(other as never, { recallScopes, newThreadRecallScope: () => setting });
    // An isolated thread from an earlier process, so the clone has to read the source's scope.
    const current = (await memoryStore.getThreadById({ threadId: (await session.thread.create()).id }))!;
    const source = { ...current, id: 'stored-source', metadata: { ...current.metadata, recallScope: 'thread' } };
    await memoryStore.saveThread({ thread: source });

    let releaseSource: () => void = () => {};
    const sourceRead = new Promise<void>(resolve => {
      releaseSource = resolve;
    });
    const getById = session.thread.getById.bind(session.thread);
    session.thread.getById = async args => {
      if (args.threadId === source.id) await sourceRead;
      return getById(args);
    };
    let cloneId: string | undefined;
    session.subscribe(event => {
      if (event.type === 'thread_created' && event.thread.id !== current.id) cloneId ??= event.thread.id;
    });
    const cloning = session.thread.clone({ sourceThreadId: source.id });
    await vi.waitFor(() => expect(cloneId).toBeDefined());

    await whileHeld({ other, cloneId: cloneId!, setSetting: scope => (setting = scope) });
    releaseSource();
    const cloneError = await cloning.then(
      () => undefined,
      (error: unknown) => error,
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    return { ...stored, cloneId: cloneId!, row: current, cloneError };
  }

  it("doesn't give a clone's id the source's scope when another session replaces the clone while its source is read", async () => {
    const { recallScopes, readMetadata, cloneId, cloneError } = await cloneWhileSourceIsHeld(
      async ({ other, cloneId, setSetting }) => {
        await other.thread.delete({ threadId: cloneId });
        setSetting('resource');
        await other.thread.create({ id: cloneId });
      },
    );

    expect(cloneError).toBeUndefined();
    expect(getThreadRecallScope(recallScopes, cloneId)).toBe('resource');
    expect((await readMetadata(cloneId))?.recallScope).toBe('resource');
  }, 30_000);

  it("doesn't keep the source's scope for a clone deleted while its source is read", async () => {
    const { recallScopes, readMetadata, memoryStore, cloneId, row, cloneError } = await cloneWhileSourceIsHeld(
      async ({ other, cloneId }) => {
        await other.thread.delete({ threadId: cloneId });
      },
    );
    // The clone is gone, so cloning reports that instead of loading it with shared memory.
    expect(String(cloneError)).toMatch(/was deleted while its memory was loading/);

    // Another process later creates a shared thread with the same id.
    await memoryStore.saveThread({
      thread: { ...row, id: cloneId, metadata: { ...row.metadata, recallScope: 'resource' } },
    });
    expect(await startRun(recallScopes, cloneId, readMetadata)).toBe('resource');
  }, 30_000);

  /** A promise and the function that settles it, for holding one step of a race. */
  function hold() {
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    return { held, release };
  }

  it("isolates a clone's run that started reading the clone's id before the clone was created", async () => {
    const { session, recallScopes, readMetadata, memoryStore } = await createStoredController(() => 'resource');
    // Give the clone a known id so a run can start on it first.
    const cloneThread = memoryStore.cloneThread.bind(memoryStore);
    memoryStore.cloneThread = args => cloneThread({ ...args, newThreadId: 'early-clone' });
    const current = (await memoryStore.getThreadById({ threadId: (await session.thread.create()).id }))!;
    const source = { ...current, id: 'stored-source', metadata: { ...current.metadata, recallScope: 'thread' } };
    await memoryStore.saveThread({ thread: source });

    // A run on the id reads storage before the clone exists, then pauses.
    const runRead = hold();
    const run = startRun(recallScopes, 'early-clone', async threadId => {
      const metadata = await readMetadata(threadId);
      await runRead.held;
      return metadata;
    });
    await new Promise(resolve => setTimeout(resolve, 10));

    // The clone is created while its source lookup is held.
    const sourceRead = hold();
    const getById = session.thread.getById.bind(session.thread);
    session.thread.getById = async args => {
      if (args.threadId === source.id) await sourceRead.held;
      return getById(args);
    };
    const cloning = session.thread.clone({ sourceThreadId: source.id });
    await vi.waitFor(() => expect(recallScopes.scopes.has('early-clone')).toBe(true));

    runRead.release();
    await new Promise(resolve => setTimeout(resolve, 10));
    sourceRead.release();
    expect(await run).toBe('thread');
    expect((await cloning).id).toBe('early-clone');
  }, 30_000);

  it("doesn't let a delayed startup read give a replacement thread the deleted thread's scope", async () => {
    let setting: RecallScope = 'resource';
    const { controller, session, recallScopes, resourceId } = await createStoredController(() => setting);
    const other = await controller.createSession({ id: 'recall-scope-other', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(other as never, { recallScopes, newThreadRecallScope: () => setting });
    await session.thread.create({ id: 'startup' });
    await vi.waitFor(async () =>
      expect((await session.thread.getById({ threadId: 'startup' }))?.metadata?.recallScope).toBe('resource'),
    );

    // The startup read returns the old row after another session replaced the thread.
    const startupRead = hold();
    const getById = session.thread.getById.bind(session.thread);
    session.thread.getById = async args => {
      const row = await getById(args);
      if (args.threadId === 'startup') await startupRead.held;
      return row;
    };
    const applying = applyRecallScopeToStartupThread(session as never, new Date(0), {
      recallScopes,
      newThreadRecallScope: () => setting,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    await other.thread.delete({ threadId: 'startup' });
    setting = 'thread';
    await other.thread.create({ id: 'startup' });
    startupRead.release();
    await applying;

    expect(getThreadRecallScope(recallScopes, 'startup')).toBe('thread');
  }, 30_000);

  it('reads the scope of a thread created elsewhere with an id that had no thread before', async () => {
    const { session, recallScopes, readMetadata, memoryStore } = await createStoredController(() => 'resource');
    const row = (await memoryStore.getThreadById({ threadId: (await session.thread.create()).id }))!;
    // Nothing is stored with the id yet, so memory shares and nothing is kept for it.
    expect(await startRun(recallScopes, 'created-elsewhere', readMetadata)).toBeUndefined();

    // Another process then creates an isolated thread with that id.
    await memoryStore.saveThread({
      thread: { ...row, id: 'created-elsewhere', metadata: { ...row.metadata, recallScope: 'thread' } },
    });
    expect(await startRun(recallScopes, 'created-elsewhere', readMetadata)).toBe('thread');
  }, 30_000);

  it("reads the replacement's scope when the thread is replaced while a run waits for its scope write", async () => {
    const { controller, session, recallScopes, readMetadata, memoryStore, resourceId } = await createStoredController(
      () => 'thread',
    );
    const other = await controller.createSession({ id: 'recall-scope-other', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(other as never, { recallScopes, newThreadRecallScope: () => 'thread' });
    // Hold the new thread's scope write.
    const scopeWrite = hold();
    const saveThread = memoryStore.saveThread.bind(memoryStore);
    let holdNextScopeWrite = true;
    memoryStore.saveThread = async args => {
      if (holdNextScopeWrite && args.thread.metadata?.recallScope !== undefined) {
        holdNextScopeWrite = false;
        await scopeWrite.held;
      }
      return saveThread(args);
    };
    const creating = session.thread.create({ id: 'replaced-while-saving' });
    const run = startRun(recallScopes, 'replaced-while-saving', readMetadata);
    await new Promise(resolve => setTimeout(resolve, 10));

    // Another session deletes the thread, and another process recreates it as isolated.
    await other.thread.delete({ threadId: 'replaced-while-saving' });
    const row = (await memoryStore.getThreadById({ threadId: (await other.thread.create()).id }))!;
    await saveThread({
      thread: { ...row, id: 'replaced-while-saving', metadata: { ...row.metadata, recallScope: 'thread' } },
    });
    scopeWrite.release();

    expect(await run).toBe('thread');
    await creating;
  }, 30_000);

  it('stops a run on an isolated thread that another session deletes while its scope write is retried', async () => {
    const { controller, session, faults, readMetadata, recallScopes, memoryStore, resourceId } =
      await createStoredController(() => 'thread');
    const other = await controller.createSession({ id: 'recall-scope-other', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(other as never, { recallScopes, newThreadRecallScope: () => 'thread' });
    faults.failing = true;
    const thread = await session.thread.create();
    faults.failing = false;

    // Hold the retry's read of the thread row.
    const retryRead = hold();
    const getThreadById = memoryStore.getThreadById.bind(memoryStore);
    let holdNextRead = true;
    memoryStore.getThreadById = async args => {
      if (holdNextRead && args.threadId === thread.id) {
        holdNextRead = false;
        await retryRead.held;
      }
      return getThreadById(args);
    };
    const run = startRun(recallScopes, thread.id, readMetadata);
    await vi.waitFor(() => expect(holdNextRead).toBe(false));
    await other.thread.delete({ threadId: thread.id });
    retryRead.release();

    await expect(run).rejects.toThrow('was deleted while its memory was loading');
  }, 30_000);

  it("applies a startup thread's scope on its first run when the startup read failed", async () => {
    const { session, readMetadata, recallScopes } = await createStoredController(() => 'thread');
    const threadId = session.thread.getId()!;
    const getById = session.thread.getById.bind(session.thread);
    let failNextRead = true;
    session.thread.getById = async args => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error('storage down');
      }
      return getById(args);
    };
    await expect(
      applyRecallScopeToStartupThread(session as never, new Date(0), {
        recallScopes,
        newThreadRecallScope: () => 'thread',
      }),
    ).rejects.toThrow('storage down');

    expect(await startRun(recallScopes, threadId, readMetadata)).toBe('thread');
    expect((await readMetadata(threadId))?.recallScope).toBe('thread');
  }, 30_000);

  it("stores a clone's scope after its source read failed, so it outlives the source", async () => {
    const { session, readMetadata, recallScopes, memoryStore } = await createStoredController(() => 'resource');
    const current = (await memoryStore.getThreadById({ threadId: (await session.thread.create()).id }))!;
    const source = { ...current, id: 'failed-source', metadata: { ...current.metadata, recallScope: 'thread' } };
    await memoryStore.saveThread({ thread: source });
    const getById = session.thread.getById.bind(session.thread);
    let failSourceRead = true;
    session.thread.getById = async args => {
      if (failSourceRead && args.threadId === source.id) {
        failSourceRead = false;
        throw new Error('storage down');
      }
      return getById(args);
    };

    const clone = await session.thread.clone({ sourceThreadId: source.id });
    expect(await startRun(recallScopes, clone.id, readMetadata)).toBe('thread');
    await vi.waitFor(async () => expect((await readMetadata(clone.id))?.recallScope).toBe('thread'));

    // With the source gone, a restarted process still reads the clone as isolated.
    await memoryStore.deleteThread({ threadId: source.id });
    expect(await startRun(createThreadRecallScopes(), clone.id, readMetadata)).toBe('thread');
  }, 30_000);

  /** Makes the session's next read of `threadId` fail, as a storage outage would. */
  function failNextSessionRead(
    session: { thread: { getById: (args: { threadId: string }) => Promise<unknown> } },
    threadId: string,
  ) {
    const getById = session.thread.getById.bind(session.thread);
    let fail = true;
    session.thread.getById = async args => {
      if (fail && args.threadId === threadId) {
        fail = false;
        throw new Error('storage down');
      }
      return getById(args);
    };
  }

  it("applies the startup thread's scope after a failed startup read even once the session moved to another thread", async () => {
    const { session, readMetadata, recallScopes } = await createStoredController(() => 'thread');
    const startupThreadId = session.thread.getId()!;
    failNextSessionRead(session, startupThreadId);
    await expect(
      applyRecallScopeToStartupThread(session as never, new Date(0), {
        recallScopes,
        newThreadRecallScope: () => 'thread',
      }),
    ).rejects.toThrow('storage down');
    await session.thread.create();

    expect(await startRun(recallScopes, startupThreadId, readMetadata)).toBe('thread');
    expect((await readMetadata(startupThreadId))?.recallScope).toBe('thread');
  }, 30_000);

  it('stops a run on a startup thread that another session deletes while its startup retry reads it', async () => {
    const { controller, session, readMetadata, recallScopes, resourceId } = await createStoredController(
      () => 'thread',
    );
    const other = await controller.createSession({ id: 'recall-scope-other', ownerId: 'owner', resourceId });
    attachOMThreadStatePersistence(other as never, { recallScopes, newThreadRecallScope: () => 'thread' });
    const startupThreadId = session.thread.getId()!;
    failNextSessionRead(session, startupThreadId);
    await expect(
      applyRecallScopeToStartupThread(session as never, new Date(0), {
        recallScopes,
        newThreadRecallScope: () => 'thread',
      }),
    ).rejects.toThrow('storage down');

    // Hold the retry's read, then delete the thread from the other session.
    const retryRead = hold();
    const getById = session.thread.getById.bind(session.thread);
    let reading = false;
    session.thread.getById = async args => {
      const row = await getById(args);
      if (!reading && args.threadId === startupThreadId) {
        reading = true;
        await retryRead.held;
      }
      return row;
    };
    const run = startRun(recallScopes, startupThreadId, readMetadata);
    await vi.waitFor(() => expect(reading).toBe(true));
    await other.thread.delete({ threadId: startupThreadId });
    retryRead.release();

    await expect(run).rejects.toThrow('was deleted while its memory was loading');
  }, 30_000);

  it('shares memory without an error when two runs load an id that has no stored thread', async () => {
    const { recallScopes, readMetadata } = await createStoredController(() => 'thread');
    const runs = await Promise.all([
      startRun(recallScopes, 'not-stored-yet', readMetadata),
      startRun(recallScopes, 'not-stored-yet', readMetadata),
    ]);
    expect(runs).toEqual([undefined, undefined]);
  }, 30_000);

  it('applies the setting as it was at startup when the startup read failed and the setting changed', async () => {
    let setting: RecallScope = 'thread';
    const { session, readMetadata, recallScopes } = await createStoredController(() => setting);
    const startupThreadId = session.thread.getId()!;
    failNextSessionRead(session, startupThreadId);
    await expect(
      applyRecallScopeToStartupThread(session as never, new Date(0), {
        recallScopes,
        newThreadRecallScope: () => setting,
      }),
    ).rejects.toThrow('storage down');
    setting = 'resource';

    expect(await startRun(recallScopes, startupThreadId, readMetadata)).toBe('thread');
    expect((await readMetadata(startupThreadId))?.recallScope).toBe('thread');
  }, 30_000);

  it("stores the clone's first resolved scope when its write is retried after the source is deleted", async () => {
    const { session, faults, readMetadata, recallScopes, memoryStore } = await createStoredController(() => 'resource');
    const current = (await memoryStore.getThreadById({ threadId: (await session.thread.create()).id }))!;
    const source = { ...current, id: 'retried-source', metadata: { ...current.metadata, recallScope: 'thread' } };
    await memoryStore.saveThread({ thread: source });
    failNextSessionRead(session, source.id);
    faults.failing = true;
    const clone = await session.thread.clone({ sourceThreadId: source.id });

    await memoryStore.deleteThread({ threadId: source.id });
    faults.failing = false;
    expect(await startRun(recallScopes, clone.id, readMetadata)).toBe('thread');
    expect((await readMetadata(clone.id))?.recallScope).toBe('thread');
  }, 30_000);

  it("gives a clone of a startup thread the startup thread's scope when the startup read failed", async () => {
    const { session, readMetadata, recallScopes } = await createStoredController(() => 'thread');
    const startupThreadId = session.thread.getId()!;
    failNextSessionRead(session, startupThreadId);
    await expect(
      applyRecallScopeToStartupThread(session as never, new Date(0), {
        recallScopes,
        newThreadRecallScope: () => 'thread',
      }),
    ).rejects.toThrow('storage down');
    await session.thread.create();

    const clone = await session.thread.clone({ sourceThreadId: startupThreadId });
    expect(await startRun(recallScopes, clone.id, readMetadata)).toBe('thread');
    await vi.waitFor(async () => expect((await readMetadata(clone.id))?.recallScope).toBe('thread'));
  }, 30_000);

  it.each([
    ['deletes the source', { recreate: false, startupIsClone: false }],
    ['replaces the source with a shared thread', { recreate: true, startupIsClone: false }],
    ['deletes a source that was cloned from an isolated thread', { recreate: false, startupIsClone: true }],
    [
      'replaces a source that was cloned from an isolated thread with a shared thread',
      { recreate: true, startupIsClone: true },
    ],
  ])(
    'keeps a clone of an isolated startup thread isolated when another session %s while the clone reads its scope',
    async (_, { recreate, startupIsClone }) => {
      // A startup thread that is itself a clone gets its isolation from its own source, not the setting.
      let setting: RecallScope = startupIsClone ? 'resource' : 'thread';
      const { controller, session, readMetadata, recallScopes, resourceId, memoryStore } = await createStoredController(
        () => setting,
      );
      const other = await controller.createSession({ id: 'recall-scope-other', ownerId: 'owner', resourceId });
      attachOMThreadStatePersistence(other as never, { recallScopes, newThreadRecallScope: () => setting });
      const startupThreadId = session.thread.getId()!;
      const isolatedAncestorId = 'isolated-ancestor';
      if (startupIsClone) {
        const row = (await memoryStore.getThreadById({ threadId: startupThreadId }))!;
        await memoryStore.saveThread({
          thread: { ...row, id: isolatedAncestorId, metadata: { ...row.metadata, recallScope: 'thread' } },
        });
        await memoryStore.saveThread({
          thread: { ...row, metadata: { clone: { sourceThreadId: isolatedAncestorId } } },
        });
      }
      failNextSessionRead(session, startupThreadId);
      await expect(
        applyRecallScopeToStartupThread(session as never, new Date(0), {
          recallScopes,
          newThreadRecallScope: () => setting,
        }),
      ).rejects.toThrow('storage down');
      await session.thread.create();
      // The startup thread's retry first fails to read its own source, then reads it again.
      if (startupIsClone) failNextSessionRead(session, isolatedAncestorId);

      // Cloning runs the startup thread's retry, which stores its isolated scope. Hold the read
      // that checks the write landed, and delete the source from the other session meanwhile.
      const verifyRead = hold();
      const getById = session.thread.getById.bind(session.thread);
      let verifying = false;
      session.thread.getById = async args => {
        const row = await getById(args);
        if (!verifying && args.threadId === startupThreadId && row?.metadata?.recallScope === 'thread') {
          verifying = true;
          await verifyRead.held;
        }
        return row;
      };
      let cloneId: string | undefined;
      session.subscribe(event => {
        if (event.type === 'thread_created') cloneId ??= event.thread.id;
      });
      const cloning = session.thread.clone({ sourceThreadId: startupThreadId });
      await vi.waitFor(() => expect(verifying).toBe(true));
      await other.thread.delete({ threadId: startupThreadId });
      if (recreate) {
        setting = 'resource';
        await other.thread.create({ id: startupThreadId });
      }
      verifyRead.release();
      await cloning;

      // The clone was copied from the isolated thread, so it stays isolated.
      expect(await startRun(recallScopes, cloneId!, readMetadata)).toBe('thread');
      await vi.waitFor(async () => expect((await readMetadata(cloneId!))?.recallScope).toBe('thread'));
    },
    30_000,
  );

  it('keeps running threads that share memory when their scope save fails', async () => {
    const { session, faults, readMetadata, recallScopes } = await createStoredController(() => 'resource');
    faults.failing = true;
    const thread = await session.thread.create();

    // A thread with no stored scope already shares memory, so a lost write changes nothing.
    expect(await startRun(recallScopes, thread.id, readMetadata)).toBe('resource');
    expect(await startRun(createThreadRecallScopes(), thread.id, readMetadata)).toBe('resource');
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
