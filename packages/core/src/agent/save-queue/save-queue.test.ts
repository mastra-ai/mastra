import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { RunFenceConflictError } from '../../storage/run-fencing';
import { MessageList } from '../message-list';
import { createSignal } from '../signals';
import type { MastraDBMessage } from '../types';
import { SaveQueueManager } from './index';

function makeTestMessage(id: string, threadId: string, role: 'user' | 'assistant', content: string): MastraDBMessage {
  return {
    id,
    role,
    content: { content, parts: [{ type: 'text', text: content }], format: 2 },
    createdAt: new Date(),
    threadId,
  };
}

describe('SaveQueueManager', () => {
  let saved: any[];
  let saveCalls: number;
  let manager: SaveQueueManager;
  let mockMemory: any;
  beforeEach(() => {
    saved = [];
    saveCalls = 0;
    mockMemory = {
      saveMessages: vi.fn(async ({ messages }) => {
        saveCalls++;
        saved.push(...messages);
      }),
    };
    manager = new SaveQueueManager({ memory: mockMemory });
  });

  it('batches saves with debounce', async () => {
    const list = new MessageList({ threadId: 'thread-1' });
    list.add(makeTestMessage('m1', 'thread-1', 'user', 'Hello'), 'user');
    manager.batchMessages(list, 'thread-1');
    list.add(makeTestMessage('m2', 'thread-1', 'user', 'Hello'), 'user');
    manager.batchMessages(list, 'thread-1');
    await new Promise(res => setTimeout(res, manager['debounceMs'] + 10));
    expect(saveCalls).toBe(1);
    expect(saved.length).toBe(2);
  });

  it('does nothing if no unsaved messages', async () => {
    const list = new MessageList({ threadId: 'thread-4' });
    await manager.flushMessages(list, 'thread-4');
    expect(saveCalls).toBe(0);
  });

  it('handles batchMessages with stale messages (forces flush)', async () => {
    const list = new MessageList({ threadId: 'thread-5' });
    const old = Date.now() - SaveQueueManager['MAX_STALENESS_MS'] - 100;
    const msg = makeTestMessage('m1', 'thread-5', 'user', 'Hello');
    msg.createdAt = new Date(old); // Ensure createdAt is stale
    list.add(msg, 'user');
    await manager.batchMessages(list, 'thread-5');
    expect(saveCalls).toBe(1);
    expect(saved[0].id).toBe('m1');
  });

  it('clearDebounce cancels pending debounce', async () => {
    const list = new MessageList({ threadId: 'thread-6' });
    list.add(makeTestMessage('m1', 'thread-6', 'user', 'Hello'), 'user');
    manager.batchMessages(list, 'thread-6');
    manager.clearDebounce('thread-6');
    await new Promise(res => setTimeout(res, manager['debounceMs'] + 10));
    expect(saveCalls).toBe(0);
  });

  it('should serialize saves with a save queue under rapid step completion', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let totalSaves = 0;

    // Spy on saveMessages to track concurrency
    mockMemory.saveMessages = vi.fn(async ({ messages }) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise(res => setTimeout(res, 20));
      concurrent--;
      saved.push(...messages);
      totalSaves++;
    });

    const manager = new SaveQueueManager({ memory: mockMemory });
    const list = new MessageList({ threadId: 'thread-concurrency' });
    const threadId = 'thread-concurrency';

    // Add and trigger saves rapidly
    const savePromises: Promise<void>[] = [];
    for (let i = 0; i < 10; i++) {
      list.add(makeTestMessage(`m${i}`, threadId, 'user', `message ${i}`), 'user');
      savePromises.push(manager.flushMessages(list, threadId));
    }
    await Promise.all(savePromises);

    expect(maxConcurrent).toBe(1);
    expect(totalSaves).toBeGreaterThan(0);
  });

  it('should flush buffered parts via drainUnsavedMessages before persisting', async () => {
    let savedMessages: any[] = [];

    mockMemory.saveMessages = async function (...args) {
      savedMessages.push(...args[0].messages);
    };

    const manager = new SaveQueueManager({ memory: mockMemory });
    const list = new MessageList({ threadId: 'thread-drain' });
    const threadId = 'thread-drain';

    list.add(makeTestMessage('m1', threadId, 'user', 'Hello'), 'user');
    list.add(makeTestMessage('m2', threadId, 'assistant', 'Hi there!'), 'response');
    list.add(makeTestMessage('m3', threadId, 'user', 'How are you?'), 'user');

    expect(savedMessages.length).toBe(0);

    await manager.flushMessages(list, threadId);

    expect(savedMessages.length).toBe(3);
    expect(list.drainUnsavedMessages().length).toBe(0);
  });

  it('filters internal working-memory and transient signal messages before saving', async () => {
    const threadId = 'thread-filter';
    const list = new MessageList({ threadId });
    const transientSignal = createSignal({
      id: 'signal-transient',
      type: 'reactive',
      contents: 'Delivery only',
      transient: true,
    }).toDBMessage({ threadId });
    const workingMemoryMessage: MastraDBMessage = {
      id: 'wm-message',
      role: 'assistant',
      createdAt: new Date(),
      threadId,
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'wm-call',
              toolName: 'updateWorkingMemory',
              args: { memory: '# Profile\n- Name: Ada' },
              result: { success: true },
            },
          },
        ],
      },
    };

    list.add(transientSignal, 'response');
    list.add(workingMemoryMessage, 'response');
    list.add(makeTestMessage('visible-message', threadId, 'assistant', 'Saved your profile.'), 'response');

    await manager.flushMessages(list, threadId);

    expect(mockMemory.saveMessages).toHaveBeenCalledOnce();
    expect(saved).toHaveLength(1);
    expect(saved[0].role).toBe('assistant');
    expect(saved[0].content.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Saved your profile.' })]),
    );
    expect(saved[0].content.parts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'tool-invocation' })]),
    );
  });

  describe('strict flush', () => {
    it.each([false, true])('rejects only the failed caller and retries restored input (guard: %s)', async guarded => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const threadId = 'thread-strict';
      await memory.createThread({ threadId, resourceId: 'resource-strict' });
      const memoryStore = (await storage.getStore('memory'))!;
      const error = new Error('initial input write failed');
      const failure = vi.spyOn(memoryStore, 'saveMessages').mockRejectedValueOnce(error);
      const manager = new SaveQueueManager({ memory });
      const list = new MessageList({ threadId, resourceId: 'resource-strict' });
      list.add(makeTestMessage('strict-input', threadId, 'user', 'Keep my request'), 'user');

      const rejected = manager.flushMessages(list, threadId, undefined, {
        throwOnError: true,
        ...(guarded ? { beforePersist: async () => {} } : {}),
      });
      const later = manager.flushMessages(list, threadId);
      try {
        await expect(rejected).rejects.toBe(error);
        await expect(later).resolves.toBeUndefined();
        const rows = await memoryStore.listMessages({ threadId, perPage: false });
        expect(rows.messages.map(message => ({ id: message.id, content: message.content.parts }))).toEqual([
          { id: 'strict-input', content: [expect.objectContaining({ type: 'text', text: 'Keep my request' })] },
        ]);
        expect(list.drainUnsavedMessages()).toEqual([]);
      } finally {
        await later;
        failure.mockRestore();
      }
    });

    it('leaves failed input retryable when the default best-effort flush resolves', async () => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const threadId = 'thread-best-effort';
      await memory.createThread({ threadId, resourceId: 'resource-best-effort' });
      const memoryStore = (await storage.getStore('memory'))!;
      const failure = vi.spyOn(memoryStore, 'saveMessages').mockRejectedValueOnce(new Error('database unavailable'));
      const manager = new SaveQueueManager({ memory });
      const list = new MessageList({ threadId, resourceId: 'resource-best-effort' });
      list.add(makeTestMessage('retry-input', threadId, 'user', 'Retry me'), 'user');
      try {
        await expect(manager.flushMessages(list, threadId)).resolves.toBeUndefined();
        expect((await memoryStore.listMessages({ threadId, perPage: false })).messages).toEqual([]);
        await manager.flushMessages(list, threadId, undefined, { throwOnError: true });
        expect(
          (await memoryStore.listMessages({ threadId, perPage: false })).messages.map(message => message.id),
        ).toEqual(['retry-input']);
      } finally {
        failure.mockRestore();
      }
    });
  });

  describe('beforePersist', () => {
    it('runs before the save and persists when it resolves', async () => {
      const order: string[] = [];
      mockMemory.saveMessages = vi.fn(async () => {
        order.push('save');
      });
      const list = new MessageList({ threadId: 'thread-guard' });
      list.add(makeTestMessage('m1', 'thread-guard', 'user', 'Hello'), 'user');

      await manager.flushMessages(list, 'thread-guard', undefined, {
        beforePersist: async () => {
          order.push('guard');
        },
      });

      expect(order).toEqual(['guard', 'save']);
    });

    it('skips the save, keeps the messages unsaved, and rejects when it rejects', async () => {
      const list = new MessageList({ threadId: 'thread-guard' });
      list.add(makeTestMessage('m1', 'thread-guard', 'user', 'Hello'), 'user');
      const guardError = new Error('superseded');

      await expect(
        manager.flushMessages(list, 'thread-guard', undefined, { beforePersist: () => Promise.reject(guardError) }),
      ).rejects.toBe(guardError);

      expect(saveCalls).toBe(0);
      expect(list.drainUnsavedMessages().map(m => m.id)).toEqual(['m1']);
    });

    it('does not poison later saves on the same thread', async () => {
      const list = new MessageList({ threadId: 'thread-guard' });
      list.add(makeTestMessage('m1', 'thread-guard', 'user', 'Hello'), 'user');

      const rejected = manager.flushMessages(list, 'thread-guard', undefined, {
        beforePersist: () => Promise.reject(new Error('superseded')),
      });
      const later = manager.flushMessages(list, 'thread-guard');

      await expect(rejected).rejects.toThrow('superseded');
      await expect(later).resolves.toBeUndefined();
      expect(saved.map(m => m.id)).toEqual(['m1']);
    });

    it.each([false, true])('rejects a storage fence conflict and leaves input retryable (strict: %s)', async strict => {
      const storage = new InMemoryStore();
      const memory = new MockMemory({ storage });
      const threadId = 'thread-fenced';
      await memory.createThread({ threadId, resourceId: 'resource-fenced' });
      const memoryStore = (await storage.getStore('memory'))!;
      const error = new RunFenceConflictError({ runId: 'run', generation: 1, ownerId: 'old-worker' }, 'saveMessages');
      const failure = vi.spyOn(memoryStore, 'saveMessages').mockRejectedValueOnce(error);
      const manager = new SaveQueueManager({ memory });
      const list = new MessageList({ threadId, resourceId: 'resource-fenced' });
      list.add(makeTestMessage('fenced-input', threadId, 'user', 'Do not lose me'), 'user');
      try {
        await expect(
          manager.flushMessages(list, threadId, undefined, {
            beforePersist: async () => {},
            throwOnError: strict,
          }),
        ).rejects.toBe(error);
        expect((await memoryStore.listMessages({ threadId, perPage: false })).messages).toEqual([]);
        await manager.flushMessages(list, threadId);
        expect(
          (await memoryStore.listMessages({ threadId, perPage: false })).messages.map(message => message.id),
        ).toEqual(['fenced-input']);
      } finally {
        failure.mockRestore();
      }
    });

    it('still logs storage errors instead of rejecting', async () => {
      const logger = { error: vi.fn() } as any;
      mockMemory.saveMessages = vi.fn(async () => {
        throw new Error('db down');
      });
      const manager = new SaveQueueManager({ memory: mockMemory, logger });
      const list = new MessageList({ threadId: 'thread-guard' });
      list.add(makeTestMessage('m1', 'thread-guard', 'user', 'Hello'), 'user');

      await expect(
        manager.flushMessages(list, 'thread-guard', undefined, { beforePersist: async () => {} }),
      ).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith('Error in enqueueSave', expect.anything());
    });
  });

  it.each(['missing', 'throws'])('still saves this turn when the history lookup %s', async mode => {
    const thread = 'thread';
    const list = new MessageList({ threadId: thread });
    const pending = (id: string) => {
      const message = makeTestMessage(id, thread, 'assistant', '');
      message.content.parts = [
        { type: 'tool-invocation', toolInvocation: { toolName: 'tool', toolCallId: id, args: {}, state: 'call' } },
      ];
      return message;
    };
    const history = pending('history');
    list.add(history, 'response');
    list.drainUnsavedMessages();
    list.markForResave(history);
    list.add(makeTestMessage('input', thread, 'user', 'Next'), 'input');
    const reply = pending('reply');
    list.add(reply, 'response');
    list.markForResave(reply);
    const lookup = vi.fn().mockRejectedValue(new Error('Read failed'));
    mockMemory.storage = { getStore: async () => (mode === 'missing' ? {} : { listMessagesById: lookup }) };
    await manager.flushMessages(list, thread, undefined, { throwOnError: true });
    expect(saved.map(m => m.id)).toEqual(['input', 'reply']);
    if (mode === 'throws') expect(lookup).toHaveBeenCalledWith({ messageIds: ['history'] });
  });

  it('keeps approval metadata on a previously saved reply without rewriting unrelated pending history', async () => {
    const list = new MessageList({ threadId: 'thread' });
    const reply = makeTestMessage('reply', 'thread', 'assistant', '');
    reply.content.parts = [
      { type: 'tool-invocation', toolInvocation: { toolName: 'tool', toolCallId: 'c', args: {}, state: 'call' } },
    ];
    const old = structuredClone(reply);
    old.id = 'old';
    list.add(old, 'memory');
    list.add(makeTestMessage('input', 'thread', 'user', 'Next'), 'input');
    list.add(reply, 'response');
    await manager.flushMessages(list, 'thread');
    const current = structuredClone(list.getPersisted.response.db()[0]!);
    const lookup = vi.fn().mockResolvedValue({ messages: [current, old] });
    mockMemory.storage = { getStore: async () => ({ listMessagesById: lookup }) };
    saved = [];
    const held = list.getPersisted.response.db()[0]!;
    held.content.metadata = { pendingToolApprovals: { c: { runId: 'run' } } };
    list.markForResave(held);
    list.markForResave(old);
    await manager.flushMessages(list, 'thread', undefined, { throwOnError: true });
    expect(lookup).toHaveBeenCalledWith({ messageIds: ['reply'] });
    expect(saved.map(m => m.id)).toEqual(['reply']);
    expect(saved[0].content.metadata).toEqual(held.content.metadata);
  });

  it('marks generated response messages when flushing through memory', async () => {
    const generatedCalls: string[][] = [];
    mockMemory.__mastraPersistGeneratedMessages = vi.fn(async ({ messages }, generatedMessageIds) => {
      generatedCalls.push([...generatedMessageIds]);
      saved.push(...messages);
      return { messages };
    });
    const manager = new SaveQueueManager({ memory: mockMemory });
    const list = new MessageList({ threadId: 'thread-generated' });

    list.add(makeTestMessage('user', 'thread-generated', 'user', 'Hello'), 'user');
    list.add(makeTestMessage('assistant', 'thread-generated', 'assistant', 'Hi'), 'response');
    await manager.flushMessages(list, 'thread-generated');

    expect(generatedCalls).toEqual([['assistant']]);
    expect(saved.map(message => message.id)).toEqual(['user', 'assistant']);
  });
});
