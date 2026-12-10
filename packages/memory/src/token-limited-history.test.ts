import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { ProcessInputArgs } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { TokenCounter } from './processors/observational-memory/token-counter';
import { Memory } from './index';

const messages: MastraDBMessage[] = Array.from({ length: 15 }, (_, i) => ({
  id: `message-${i}`,
  role: 'user',
  threadId: 'thread',
  resourceId: 'resource',
  createdAt: new Date(1700000000000 + i * 1000),
  content: { format: 2, parts: [{ type: 'text', text: 'A historical conversation message. '.repeat(30) }] },
}));

describe('messageHistory history', () => {
  it('normalizes pagination without imposing the default message count on token-only history', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage, options: { messageHistory: { maxTokens: 1000 } } });
    await memory.saveThread({
      thread: { id: 'thread', resourceId: 'resource', createdAt: new Date(), updatedAt: new Date() },
    });
    const store = (await storage.getStore('memory'))!;
    await store.saveMessages({ messages });
    const listMessages = vi.spyOn(store, 'listMessages');
    const recalled = await memory.recall({ threadId: 'thread', resourceId: 'resource' });
    expect(recalled.messages.length).toBeGreaterThan(0);
    expect(recalled.messages.length).toBeLessThan(messages.length);
    expect(recalled.messages.at(-1)?.id).toBe('message-14');
    expect(listMessages).not.toHaveBeenCalledWith(expect.objectContaining({ perPage: false }));
    expect(listMessages.mock.calls.every(([input]) => input.includeTotal === false)).toBe(true);
    expect(
      (
        await memory.recall({
          threadId: 'thread',
          resourceId: 'resource',
          threadConfig: { lastMessages: 3 },
        })
      ).messages.map(m => m.id),
    ).toEqual(['message-13', 'message-14']);
    expect(
      (
        await memory.recall({
          threadId: 'thread',
          resourceId: 'resource',
          threadConfig: { lastMessages: 0 },
        })
      ).messages,
    ).toEqual([]);
    expect(
      (await memory.recall({ threadId: 'thread', resourceId: 'resource', threadConfig: { lastMessages: false } }))
        .messages,
    ).toEqual([]);
    expect(
      (
        await memory.recall({
          threadId: 'thread',
          resourceId: 'resource',
          perPage: false,
          threadConfig: { lastMessages: false },
        })
      ).messages,
    ).toHaveLength(15);
  });

  it('treats a zero token budget as disabled before thread validation', async () => {
    const storage = new InMemoryStore();
    const store = (await storage.getStore('memory'))!;
    const listMessages = vi.spyOn(store, 'listMessages');
    const getThread = vi.spyOn(store, 'getThreadById');
    const memory = new Memory({ storage, options: { messageHistory: { maxTokens: 0 } } });

    await expect(memory.recall({ threadId: 'missing', resourceId: 'resource' })).resolves.toMatchObject({
      messages: [],
    });
    expect(listMessages).not.toHaveBeenCalled();
    expect(getThread).not.toHaveBeenCalled();
  });

  it('bounds direct context retrieval and respects matching persisted boundaries', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage, options: { messageHistory: { maxTokens: 500, atMaxRemoveTokens: 100 } } });
    await memory.saveThread({
      thread: { id: 'thread', resourceId: 'resource', createdAt: new Date(), updatedAt: new Date() },
    });
    const store = (await storage.getStore('memory'))!;
    await store.saveMessages({ messages });
    const context = await memory.getContext({ threadId: 'thread', resourceId: 'resource' });
    const counter = new TokenCounter();
    expect(context.messages.length).toBeGreaterThan(0);
    expect(context.messages.length).toBeLessThan(messages.length);
    expect(context.messages.at(-1)?.id).toBe('message-14');
    expect(context.messages.reduce((total, message) => total + counter.countMessage(message), 24)).toBeLessThanOrEqual(
      400,
    );

    await store.patchThread({
      id: 'thread',
      metadata: {
        memoryTokenLimiter: {
          createdAt: messages[14]!.createdAt.toISOString(),
          messageIds: ['message-14'],
          maxTokens: 500,
          atMaxRemoveTokens: 100,
        },
      },
    });
    expect((await memory.getContext({ threadId: 'thread' })).messages).toEqual([]);
    // A runtime count cap layers on the configured token budget, so the persisted boundary still applies.
    expect((await memory.getContext({ threadId: 'thread', memoryConfig: { lastMessages: 3 } })).messages).toEqual([]);
    // A different budget invalidates the persisted boundary.
    expect(
      (await memory.getContext({ threadId: 'thread', memoryConfig: { messageHistory: { maxTokens: 10000 } } }))
        .messages,
    ).toHaveLength(15);
  });

  it('uses the observational-memory counter in the automatically injected limiter', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage, options: { messageHistory: { maxTokens: 500, atMaxRemoveTokens: 100 } } });
    const thread = await memory.saveThread({
      thread: { id: 'thread', resourceId: 'resource', createdAt: new Date(), updatedAt: new Date() },
    });
    await (await storage.getStore('memory'))!.saveMessages({ messages });
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread, resourceId: 'resource' });
    const processors = await memory.getInputProcessors([], requestContext);
    const messageList = new MessageList();
    const counter = vi.spyOn(TokenCounter.prototype, 'countMessage');
    try {
      for (const processor of processors) {
        const args: ProcessInputArgs = {
          messageList,
          messages: messageList.get.all.db(),
          requestContext,
          systemMessages: [],
          state: {},
          retryCount: 0,
          abort: reason => {
            throw new Error(reason);
          },
        };
        await processor.processInput?.(args);
      }
      expect(counter).toHaveBeenCalled();
      expect(messageList.get.all.db().length).toBeLessThan(messages.length);
      expect(messageList.get.all.db().at(-1)?.id).toBe('message-14');
      const saved = await memory.getThreadById({ threadId: 'thread' });
      expect(saved?.metadata?.memoryTokenLimiter).toBeDefined();
    } finally {
      counter.mockRestore();
    }
  });

  it('lets a caller write back the limiter boundary it read, but not change it', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage, options: { messageHistory: { maxTokens: 500, atMaxRemoveTokens: 100 } } });
    const thread = await memory.saveThread({
      thread: { id: 'thread', resourceId: 'resource', createdAt: new Date(), updatedAt: new Date() },
    });
    await (await storage.getStore('memory'))!.saveMessages({ messages });
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread, resourceId: 'resource' });
    const messageList = new MessageList();
    for (const processor of await memory.getInputProcessors([], requestContext)) {
      await processor.processInput?.({
        messageList,
        messages: messageList.get.all.db(),
        requestContext,
        systemMessages: [],
        state: {},
        retryCount: 0,
        abort: reason => {
          throw new Error(reason);
        },
      });
    }
    const read = (await memory.getThreadById({ threadId: 'thread' }))!;
    const boundary = read.metadata?.memoryTokenLimiter as Record<string, unknown>;
    expect(boundary).toBeDefined();

    await memory.updateThread({ id: 'thread', title: 'renamed', metadata: { ...read.metadata, topic: 'a' } });
    await memory.saveThread({ thread: { ...read, title: 'saved', metadata: { ...read.metadata, topic: 'b' } } });
    const written = (await memory.getThreadById({ threadId: 'thread' }))!;
    expect(written.title).toBe('saved');
    expect(written.metadata).toMatchObject({ topic: 'b', memoryTokenLimiter: boundary });

    await expect(
      memory.updateThread({
        id: 'thread',
        title: 'forged',
        metadata: { ...written.metadata, memoryTokenLimiter: { ...boundary, messageIds: ['message-0'] } },
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    await expect(
      memory.saveThread({
        thread: { ...written, metadata: { ...written.metadata, memoryTokenLimiter: { ...boundary, maxTokens: 1 } } },
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    await expect(
      memory.saveThread({
        thread: {
          id: 'other',
          resourceId: 'resource',
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { memoryTokenLimiter: boundary },
        },
      }),
    ).rejects.toMatchObject({ id: 'BRANCH_MUTATION_CONFLICT' });
    const after = (await memory.getThreadById({ threadId: 'thread' }))!;
    expect(after.title).toBe('saved');
    expect(after.metadata?.memoryTokenLimiter).toEqual(boundary);
    expect(await memory.getThreadById({ threadId: 'other' })).toBeNull();
  });
});
