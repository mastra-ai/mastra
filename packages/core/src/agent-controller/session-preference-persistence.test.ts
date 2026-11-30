import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../agent';
import { InMemoryStore } from '../storage/mock';
import { AgentController } from './agent-controller';
import { createMockWorkspace } from './test-utils';

function createController(storage: InMemoryStore, initialState: Record<string, unknown> = {}, stateSchema?: unknown) {
  const agent = new Agent({
    name: 'test-agent',
    instructions: 'You are a test agent.',
    model: { provider: 'openai', name: 'gpt-4o', toolChoice: 'auto' },
  });

  return new AgentController({
    workspace: createMockWorkspace(),
    id: 'test-controller',
    storage,
    initialState: initialState as any,
    ...(stateSchema ? { stateSchema: stateSchema as any } : {}),
    modes: [{ id: 'default', name: 'Default', default: true, agent }],
  });
}

describe('AgentController session preference persistence (thinkingLevel, notifications)', () => {
  let storage: InMemoryStore;

  beforeEach(() => {
    storage = new InMemoryStore();
  });

  it('mirrors thinkingLevel and notifications into thread metadata on state updates', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    const thread = await session.thread.create();
    await session.state.set({ thinkingLevel: 'high', notifications: 'bell' } as any);

    const memory = await storage.getStore('memory');
    const savedThread = await memory?.getThreadById({ threadId: thread.id });
    expect(savedThread?.metadata?.thinkingLevel).toBe('high');
    expect(savedThread?.metadata?.notifications).toBe('bell');
  });

  it('does not mirror non-preference state keys into thread metadata', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    const thread = await session.thread.create();
    await session.state.set({ yolo: true, thinkingLevel: 'low' } as any);

    const memory = await storage.getStore('memory');
    const savedThread = await memory?.getThreadById({ threadId: thread.id });
    expect(savedThread?.metadata?.thinkingLevel).toBe('low');
    expect(savedThread?.metadata?.yolo).toBeUndefined();
  });

  it('restores preferences from thread metadata after a simulated restart', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    const thread = await session.thread.create();
    await session.state.set({ thinkingLevel: 'xhigh', notifications: 'system' } as any);

    // Simulate a host restart: a fresh controller + session over the same storage.
    const restarted = createController(storage);
    await restarted.init();
    const restartedSession = await restarted.createSession({ id: 'restarted-session', ownerId: 'test-owner' });
    await restartedSession.thread.switch({ threadId: thread.id });

    expect((restartedSession.state.get() as any).thinkingLevel).toBe('xhigh');
    expect((restartedSession.state.get() as any).notifications).toBe('system');
  });

  it('deletes a cleared preference so it stays cleared after restart', async () => {
    const stateSchema = z.object({
      thinkingLevel: z.preprocess(
        value => (value === null ? undefined : value),
        z.enum(['off', 'low', 'medium', 'high']).optional(),
      ),
    });
    const controller = createController(storage, {}, stateSchema);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();

    await session.state.set({ thinkingLevel: 'high' });
    await session.state.set({ thinkingLevel: null });

    const memory = await storage.getStore('memory');
    const savedThread = await memory?.getThreadById({ threadId: thread.id });
    expect(Object.hasOwn(savedThread?.metadata ?? {}, 'thinkingLevel')).toBe(false);

    const restarted = createController(storage, {}, stateSchema);
    await restarted.init();
    const restartedSession = await restarted.createSession({ id: 'restarted-session', ownerId: 'test-owner' });
    await restartedSession.thread.switch({ threadId: thread.id });

    expect(restartedSession.state.get().thinkingLevel).toBeUndefined();
  });

  it('restores preferences when switching back to a thread', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    const threadA = await session.thread.create();
    await session.state.set({ thinkingLevel: 'medium', notifications: 'both' } as any);

    await session.thread.create();
    await session.state.set({ thinkingLevel: 'off', notifications: 'off' } as any);

    await session.thread.switch({ threadId: threadA.id });

    expect((session.state.get() as any).thinkingLevel).toBe('medium');
    expect((session.state.get() as any).notifications).toBe('both');
  });

  it('keeps isolatedMemory on its own thread across new threads, switches and restarts', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });

    const isolated = await session.thread.create();
    await session.state.set({ isolatedMemory: true } as any);

    const memory = await storage.getStore('memory');
    const savedIsolated = await memory?.getThreadById({ threadId: isolated.id });
    expect(savedIsolated?.metadata?.isolatedMemory).toBe(true);

    const later = await session.thread.create();
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
    const savedLater = await memory?.getThreadById({ threadId: later.id });
    expect(savedLater?.metadata?.isolatedMemory).toBeUndefined();

    await session.thread.switch({ threadId: isolated.id });
    expect((session.state.get() as any).isolatedMemory).toBe(true);

    await session.thread.switch({ threadId: later.id });
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();

    const restarted = createController(storage);
    await restarted.init();
    const restartedSession = await restarted.createSession({ id: 'restarted-session', ownerId: 'test-owner' });
    await restartedSession.thread.switch({ threadId: isolated.id });
    expect((restartedSession.state.get() as any).isolatedMemory).toBe(true);
  });

  it('writes isolatedMemory in the first insert, so a reader listing the thread never sees it unflagged', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    await session.thread.create();

    // A sibling resource-scoped observer lists the resource right after each insert.
    const memory = (await storage.getStore('memory'))!;
    const saveThread = memory.saveThread.bind(memory);
    const flagAtInsert = new Map<string, unknown>();
    vi.spyOn(memory, 'saveThread').mockImplementation(async args => {
      const saved = await saveThread(args);
      if (!flagAtInsert.has(args.thread.id)) {
        const { threads } = await memory.listThreads({ filter: { resourceId: args.thread.resourceId } });
        flagAtInsert.set(
          args.thread.id,
          threads.find(thread => thread.id === args.thread.id)?.metadata?.isolatedMemory,
        );
      }
      return saved;
    });

    // Setting the flag after creation leaves a window in which the thread is listed as ordinary.
    const setLater = await session.thread.create();
    await session.state.set({ isolatedMemory: true } as any);
    expect(flagAtInsert.get(setLater.id)).toBeUndefined();
    expect((await memory.getThreadById({ threadId: setLater.id }))?.metadata?.isolatedMemory).toBe(true);

    const isolated = await session.thread.create({ isolatedMemory: true });
    expect(flagAtInsert.get(isolated.id)).toBe(true);
    expect((session.state.get() as any).isolatedMemory).toBe(true);

    const ordinary = await session.thread.create();
    expect(flagAtInsert.get(ordinary.id)).toBeUndefined();
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
  });

  it('writes isolatedMemory in the first insert of a session that has not bound a thread yet', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({
      id: 'test-session',
      ownerId: 'test-owner',
      createInitialThread: false,
    });

    const thread = await session.thread.create({ isolatedMemory: true });
    const memory = await storage.getStore('memory');
    expect((await memory?.getThreadById({ threadId: thread.id }))?.metadata?.isolatedMemory).toBe(true);
    expect((session.state.get() as any).isolatedMemory).toBe(true);
  });

  it('rejects turning on isolatedMemory for a thread that already has messages', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();
    const memory = (await storage.getStore('memory'))!;
    await memory.saveMessages({
      messages: [
        {
          id: 'earlier',
          role: 'user',
          threadId: thread.id,
          resourceId: thread.resourceId,
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'earlier work' }] },
        },
      ] as any,
    });

    await expect(session.state.set({ isolatedMemory: true } as any)).rejects.toThrow(/already has messages/);
    await expect(
      session.thread.setSettingOn({ threadId: thread.id, key: 'isolatedMemory', value: true }),
    ).rejects.toThrow(/already has messages/);
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata?.isolatedMemory).toBeUndefined();

    // A thread created isolated keeps accepting the same value after it has messages.
    const isolated = await session.thread.create({ isolatedMemory: true });
    await memory.saveMessages({
      messages: [
        {
          id: 'isolated-first',
          role: 'user',
          threadId: isolated.id,
          resourceId: isolated.resourceId,
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'fresh start' }] },
        },
      ] as any,
    });
    await expect(session.state.set({ isolatedMemory: true } as any)).resolves.toBeUndefined();
  });

  it('rejects creating an isolated thread over an existing thread id that has messages', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();
    const memory = (await storage.getStore('memory'))!;
    await memory.saveMessages({
      messages: [
        {
          id: 'earlier',
          role: 'user',
          threadId: thread.id,
          resourceId: thread.resourceId,
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'earlier work' }] },
        },
      ] as any,
    });

    await expect(session.thread.create({ id: thread.id, isolatedMemory: true })).rejects.toThrow(
      /already has messages/,
    );
    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata?.isolatedMemory).toBeUndefined();
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
  });

  it('rejects startup isolation when an unbound session creates over an existing thread id that has messages', async () => {
    const controller = createController(storage, { isolatedMemory: true });
    await controller.init();
    const session = await controller.createSession({
      id: 'test-session',
      ownerId: 'test-owner',
      createInitialThread: false,
      resumeLatestThread: false,
    });
    const memory = (await storage.getStore('memory'))!;
    const now = new Date();
    await memory.saveThread({
      thread: { id: 'populated', resourceId: 'test-controller', title: '', createdAt: now, updatedAt: now },
    });
    await memory.saveMessages({
      messages: [
        {
          id: 'earlier',
          role: 'user',
          threadId: 'populated',
          resourceId: 'test-controller',
          createdAt: now,
          content: { format: 2, parts: [{ type: 'text', text: 'earlier work' }] },
        },
      ] as any,
    });

    await expect(session.thread.create({ id: 'populated' })).rejects.toThrow(/already has messages/);
    expect((await memory.getThreadById({ threadId: 'populated' }))?.metadata?.isolatedMemory).toBeUndefined();
  });

  it('keeps isolatedMemory when thread.create reuses the id of an isolated thread', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const isolated = await session.thread.create({ isolatedMemory: true });
    const memory = (await storage.getStore('memory'))!;
    await memory.saveMessages({
      messages: [
        {
          id: 'isolated-first',
          role: 'user',
          threadId: isolated.id,
          resourceId: isolated.resourceId,
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'fresh start' }] },
        },
      ] as any,
    });
    await session.thread.create();

    await session.thread.create({ id: isolated.id });

    expect((await memory.getThreadById({ threadId: isolated.id }))?.metadata?.isolatedMemory).toBe(true);
    expect((session.state.get() as any).isolatedMemory).toBe(true);
  });

  it('turns isolatedMemory on live when thread.create reuses an isolated id after a live write', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();
    await session.state.set({ isolatedMemory: false } as any);
    const memory = (await storage.getStore('memory'))!;
    const stored = (await memory.getThreadById({ threadId: thread.id }))!;
    await memory.saveThread({ thread: { ...stored, metadata: { ...stored.metadata, isolatedMemory: true } } });

    await session.thread.create({ id: thread.id });

    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata?.isolatedMemory).toBe(true);
    expect((session.state.get() as any).isolatedMemory).toBe(true);
  });

  it('rejects turning on isolatedMemory when saving it fails, and leaves it off', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();
    const memory = (await storage.getStore('memory'))!;
    const save = vi.spyOn(memory, 'saveThread').mockRejectedValueOnce(new Error('disk full'));

    await expect(session.state.set({ isolatedMemory: true } as any)).rejects.toThrow(/Could not save isolatedMemory/);
    save.mockRestore();

    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata?.isolatedMemory).toBeUndefined();
  });

  it('checks the validated isolatedMemory value, so a schema that coerces it cannot skip the check', async () => {
    const stateSchema = z.object({
      isolatedMemory: z.preprocess(value => (value === 'on' ? true : value), z.boolean().optional()),
    });
    const controller = createController(storage, {}, stateSchema);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();
    const memory = (await storage.getStore('memory'))!;
    await memory.saveMessages({
      messages: [
        {
          id: 'earlier',
          role: 'user',
          threadId: thread.id,
          resourceId: thread.resourceId,
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'earlier work' }] },
        },
      ] as any,
    });

    await expect(session.state.set({ isolatedMemory: 'on' } as any)).rejects.toThrow(/already has messages/);
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
    expect((await memory.getThreadById({ threadId: thread.id }))?.metadata?.isolatedMemory).toBeUndefined();
  });

  it('checks isolatedMemory that a schema transform derives from another field', async () => {
    const stateSchema = z
      .object({ privateMode: z.boolean().optional(), isolatedMemory: z.boolean().optional() })
      .transform(state => (state.privateMode ? { ...state, isolatedMemory: true } : state));
    const controller = createController(storage, {}, stateSchema as any);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const memory = (await storage.getStore('memory'))!;

    const fresh = await session.thread.create();
    await session.state.set({ privateMode: true } as any);
    expect((session.state.get() as any).isolatedMemory).toBe(true);
    expect((await memory.getThreadById({ threadId: fresh.id }))?.metadata?.isolatedMemory).toBe(true);

    const populated = await session.thread.create();
    await memory.saveMessages({
      messages: [
        {
          id: 'earlier',
          role: 'user',
          threadId: populated.id,
          resourceId: populated.resourceId,
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'earlier work' }] },
        },
      ] as any,
    });

    await expect(session.state.set({ privateMode: true } as any)).rejects.toThrow(/already has messages/);
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
    expect((await memory.getThreadById({ threadId: populated.id }))?.metadata?.isolatedMemory).toBeUndefined();
  });

  it('does not seed isolatedMemory from a session tag', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({
      id: 'test-session',
      ownerId: 'test-owner',
      tags: { isolatedMemory: 'team-a', projectPath: '/repo' },
    });

    const thread = await session.thread.create();
    expect((session.state.get() as any).isolatedMemory).toBeUndefined();
    expect((session.state.get() as any).projectPath).toBe('/repo');

    const memory = await storage.getStore('memory');
    const saved = await memory?.getThreadById({ threadId: thread.id });
    expect(saved?.metadata?.isolatedMemory).toBeUndefined();
  });

  it('restores each valid preference even when the other stored value is invalid', async () => {
    const stateSchema = z.object({
      thinkingLevel: z.enum(['off', 'low', 'medium', 'high']).optional(),
      notifications: z.enum(['off', 'bell', 'system', 'both']).optional(),
    });
    const controller = createController(storage, {}, stateSchema);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const thread = await session.thread.create();

    // A stale deployment left an invalid thinkingLevel behind; notifications is fine.
    const memory = await storage.getStore('memory');
    await memory!.updateThread({
      id: thread.id,
      title: 'thread',
      metadata: { thinkingLevel: 'turbo', notifications: 'bell' },
    });

    const restarted = createController(storage, {}, stateSchema);
    await restarted.init();
    const restartedSession = await restarted.createSession({ id: 'restarted-session', ownerId: 'test-owner' });
    await restartedSession.thread.switch({ threadId: thread.id });

    // The invalid value is dropped; the valid one still restores.
    expect((restartedSession.state.get() as any).thinkingLevel).toBeUndefined();
    expect((restartedSession.state.get() as any).notifications).toBe('bell');
  });

  it('persists a queued preference update to the thread that was active when it was requested', async () => {
    const controller = createController(storage);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const threadA = await session.thread.create();

    // Jam the update queue so the preference write is still pending when the
    // session switches threads.
    let releaseBlock!: () => void;
    let markBlockStarted!: () => void;
    const block = new Promise<void>(resolve => {
      releaseBlock = resolve;
    });
    const blockStarted = new Promise<void>(resolve => {
      markBlockStarted = resolve;
    });
    const blocker = session.state.update(async () => {
      markBlockStarted();
      await block;
      return { updates: {}, result: undefined };
    });
    await blockStarted;
    const pending = session.state.set({ thinkingLevel: 'high' } as any);

    const threadB = await session.thread.create();
    releaseBlock();
    await blocker;
    await pending;

    const memory = await storage.getStore('memory');
    const savedA = await memory?.getThreadById({ threadId: threadA.id });
    const savedB = await memory?.getThreadById({ threadId: threadB.id });
    // The write lands on thread A (active at request time), never on thread B.
    expect(savedA?.metadata?.thinkingLevel).toBe('high');
    expect(savedB?.metadata?.thinkingLevel).toBeUndefined();
  });
});
