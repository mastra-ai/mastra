/**
 * #27261: a message saved in the same millisecond as the observation boundary, but after the observed one, was
 * dropped from the next turn. The load filtered on `createdAt > lastObservedAt`, and a fallback prune compared
 * `<= lastObservedAt` with no id tie-break. Real Memory + a real LibSQL file; two messages share one `createdAt`.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const T = new Date('2026-01-01T10:00:00.000Z');
let threadId = 'thread-27261';
const resourceId = 'resource-27261';

describe('#27261 same-millisecond observation boundary (real LibSQL)', () => {
  let dir: string;
  let store: LibSQLStore;
  let memory: Memory;

  beforeEach(async () => {
    // The buffering cursor cache is process-wide and keyed by thread, so each test gets its own thread.
    threadId = `thread-27261-${randomUUID()}`;
    dir = await mkdtemp(join(tmpdir(), 'om-27261-'));
    store = new LibSQLStore({ id: 'om-27261', url: `file:${join(dir, 'mastra.db')}` });
    memory = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: 'openai/gpt-4o-mini', messageTokens: 1_000_000, bufferTokens: false },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 't',
        createdAt: new Date(T.getTime() - 1000),
        updatedAt: T,
        metadata: {},
      },
    });
    await memory.saveMessages({
      messages: ['a', 'b'].map(id => ({
        id,
        threadId,
        resourceId,
        role: 'user' as const,
        createdAt: T,
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: `message-${id}-body` }] },
      })),
    });
    // One observation cycle whose batch ended at `a`; `b` was saved in the same millisecond, after it.
    const record = await (await memory.omEngine)!.getOrCreateRecord(threadId, resourceId);
    const memoryStore = await store.getStore('memory');
    await memoryStore!.updateActiveObservations({
      id: record.id,
      observations: '* observed a',
      tokenCount: 10,
      lastObservedAt: T,
      observedMessageIds: ['a'],
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads the tied unobserved message into the next turn context', async () => {
    const context = await memory.getContext({ threadId, resourceId });
    expect(context.messages.map(m => m.id)).toContain('b');
  });

  it('sends the tied unobserved message to the model and not the observed one', async () => {
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doGenerate: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [{ type: 'text', text: 'ok' }],
          warnings: [],
        };
      },
      doStream: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'ok' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const agent = new Agent({ id: 'a-27261', name: 'a', instructions: 'help', model: model as never, memory });
    await agent.generate('next question', { memory: { thread: threadId, resource: resourceId } });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('message-b-body');
    expect(prompts[0]).not.toContain('message-a-body');
  });

  it.each([0, 1])('keeps a message saved %i ms after the last message of an activated chunk', async offset => {
    const open = () =>
      new Memory({
        storage: store,
        options: {
          lastMessages: 10,
          observationalMemory: {
            enabled: true,
            observation: {
              model: 'openai/gpt-4o-mini',
              messageTokens: 100_000,
              bufferTokens: 1_000,
              bufferActivation: 1,
            },
            reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
          },
        },
      });
    const save = (id: string, createdAt: Date) =>
      memory.saveMessages({
        messages: [
          {
            id,
            threadId,
            resourceId,
            role: 'user' as const,
            createdAt,
            content: { format: 2 as const, parts: [{ type: 'text' as const, text: `message-${id}-body` }] },
          },
        ],
      });
    // A thread that was never observed synchronously, so its record lists no observed ids.
    threadId = `thread-async-${randomUUID()}`;
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 't', createdAt: T, updatedAt: T, metadata: {} },
    });
    const newest = new Date(T.getTime() + 5);
    await save('first', T);
    await save('last', newest);
    const engine = (await open().omEngine)!;
    vi.spyOn(engine.observer, 'call').mockResolvedValue({ observations: '* user asked something' });
    expect((await engine.buffer({ threadId, resourceId, skipMinimumTokenCheck: true })).buffered).toBe(true);
    const activation = await engine.activate({ threadId, resourceId });
    expect(activation.activatedMessageIds).toEqual(['first', 'last']);

    await save('late', new Date(newest.getTime() + offset));
    // A new instance, so everything it knows comes from the database.
    const { messages } = await open().getContext({ threadId, resourceId });
    expect(messages.map(m => m.id)).toEqual(['late']);
  });

  it('observes the tied unobserved message exactly once, then prunes it', async () => {
    const observerPrompts: string[] = [];
    const observer = new MockLanguageModelV2({
      doGenerate: async options => {
        observerPrompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [{ type: 'text', text: '<observations>\n* user asked something\n</observations>' }],
          warnings: [],
        };
      },
      doStream: async options => {
        observerPrompts.push(JSON.stringify(options.prompt));
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: '<observations>\\n* user asked something\\n</observations>' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const observing = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: observer as never, messageTokens: 1, bufferTokens: false },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const prompts: string[] = [];
    const main = new MockLanguageModelV2({
      doGenerate: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [{ type: 'text', text: 'ok' }],
          warnings: [],
        };
      },
      doStream: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'ok' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const agent = new Agent({
      id: 'o-27261',
      name: 'o',
      instructions: 'help',
      model: main as never,
      memory: observing,
    });
    const options = { memory: { thread: threadId, resource: resourceId } };
    await agent.generate('first', options);

    const memoryStore = await store.getStore('memory');
    const record = await memoryStore!.getObservationalMemory(threadId, resourceId);
    expect(record?.observedMessageIds).toContain('b');
    expect(record?.observedMessageIds?.filter(id => id === 'a')).toHaveLength(1);
    const observedBodies = observerPrompts.join('');
    expect(observedBodies).toContain('message-b-body');
    expect(observedBodies).not.toContain('message-a-body');

    prompts.length = 0;
    observerPrompts.length = 0;
    await agent.generate('second', options);
    expect(prompts.join('')).not.toContain('message-b-body');
    expect(observerPrompts.join('')).not.toContain('message-b-body');
  });

  it('observe() with no messages loads and observes the tied message, not the observed one', async () => {
    const observerPrompts: string[] = [];
    const text = '<observations>\n* user asked something\n</observations>';
    const observer = new MockLanguageModelV2({
      doGenerate: async options => {
        observerPrompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [{ type: 'text', text }],
          warnings: [],
        };
      },
      doStream: async options => {
        observerPrompts.push(JSON.stringify(options.prompt));
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: text },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const observing = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: observer as never, messageTokens: 1, bufferTokens: false },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const engine = (await observing.omEngine)!;
    await engine.observe({ threadId, resourceId, force: true });

    const memoryStore = await store.getStore('memory');
    const record = await memoryStore!.getObservationalMemory(threadId, resourceId);
    expect(record?.observedMessageIds).toContain('b');
    expect(observerPrompts.join('')).toContain('message-b-body');
    expect(observerPrompts.join('')).not.toContain('message-a-body');
  });

  it('buffer() from storage includes the tied message with a later one, and activation observes both', async () => {
    const text = '<observations>\n* user asked something\n</observations>';
    const observer = new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        content: [{ type: 'text', text }],
        warnings: [],
      }),
      doStream: async () => {
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: text },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const buffering = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: observer as never, messageTokens: 100_000, bufferTokens: 1_000, bufferActivation: 1 },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const engine = (await buffering.omEngine)!;
    await memory.saveMessages({
      messages: [
        {
          id: 'c',
          threadId,
          resourceId,
          role: 'user' as const,
          createdAt: new Date(T.getTime() + 5),
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'message-c-body' }] },
        },
      ],
    });
    await engine.buffer({ threadId, resourceId, skipMinimumTokenCheck: true });

    const memoryStore = await store.getStore('memory');
    const buffered = await memoryStore!.getObservationalMemory(threadId, resourceId);
    expect(buffered?.bufferedObservationChunks?.flatMap(chunk => chunk.messageIds)).toEqual(['b', 'c']);

    const act = await engine.activate({ threadId, resourceId });
    expect(act.activated).toBe(true);
    expect(act.activatedMessageIds).toEqual(expect.arrayContaining(['b', 'c']));
  });

  it('observes the tied message when the record lists no ids and only the thread cursor marks the boundary', async () => {
    const text = '<observations>\n* user asked something\n</observations>';
    const prompts: string[] = [];
    const observer = new MockLanguageModelV2({
      doGenerate: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [{ type: 'text', text }],
          warnings: [],
        };
      },
      doStream: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: text },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const observing = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: observer as never, messageTokens: 1, bufferTokens: false },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const memoryStore = await store.getStore('memory');
    const record = await (await observing.omEngine)!.getOrCreateRecord(threadId, resourceId);
    await memoryStore!.updateActiveObservations({
      id: record.id,
      observations: '* observed a',
      tokenCount: 10,
      lastObservedAt: T,
      observedMessageIds: [],
    });
    await store.getStore('memory').then(m =>
      m!.updateThread({
        id: threadId,
        title: 't',
        metadata: { mastra: { om: { lastObservedMessageCursor: { createdAt: T.toISOString(), id: 'a' } } } },
      }),
    );
    await (await observing.omEngine)!.observe({ threadId, resourceId, force: true });

    const after = await memoryStore!.getObservationalMemory(threadId, resourceId);
    expect(after?.observedMessageIds).toContain('b');
    expect(prompts.join('')).toContain('message-b-body');
    expect(prompts.join('')).not.toContain('message-a-body');
  });

  it('triggerAsyncBuffering buffers the tied message with a later one, and activation observes both', async () => {
    const text = '<observations>\n* user asked something\n</observations>';
    const observer = new MockLanguageModelV2({
      doGenerate: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        content: [{ type: 'text', text }],
        warnings: [],
      }),
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: text },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      }),
    });
    const buffering = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: observer as never, messageTokens: 100_000, bufferTokens: 1, bufferActivation: 1 },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const engine = (await buffering.omEngine)!;
    const later = {
      id: 'c',
      threadId,
      resourceId,
      role: 'user' as const,
      createdAt: new Date(T.getTime() + 5),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'message-c-body' }] },
    };
    await buffering.saveMessages({ messages: [later] });
    const stored = (await memory.recall({ threadId, resourceId })).messages;
    const record = await engine.getOrCreateRecord(threadId, resourceId);
    const unobservedMessages = stored.filter(m => m.id !== 'a');
    const triggered = await engine.triggerAsyncBuffering({
      threadId,
      resourceId,
      record,
      pendingTokens: 50_000,
      unbufferedPendingTokens: 50_000,
      unobservedMessages,
      threshold: 1,
    });
    expect(triggered).toBe(true);
    await engine.settled({ threadId, resourceId });

    const memoryStore = await store.getStore('memory');
    let buffered = await memoryStore!.getObservationalMemory(threadId, resourceId);
    for (let i = 0; i < 100 && !buffered?.bufferedObservationChunks?.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      buffered = await memoryStore!.getObservationalMemory(threadId, resourceId);
    }
    expect(buffered?.bufferedObservationChunks?.flatMap(chunk => chunk.messageIds)).toEqual(['b', 'c']);
    const act = await engine.activate({ threadId, resourceId });
    expect(act.activatedMessageIds).toEqual(expect.arrayContaining(['b', 'c']));
  });

  it('makes no Observer call for the tied message alone, keeps it in context, then buffers it with a later one', async () => {
    const text = '<observations>\n* user asked something\n</observations>';
    const prompts: string[] = [];
    const observer = new MockLanguageModelV2({
      doGenerate: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop',
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [{ type: 'text', text }],
          warnings: [],
        };
      },
      doStream: async options => {
        prompts.push(JSON.stringify(options.prompt));
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: text },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
        };
      },
    });
    const buffering = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          observation: { model: observer as never, messageTokens: 100_000, bufferTokens: 1_000, bufferActivation: 1 },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const engine = (await buffering.omEngine)!;
    const alone = await engine.buffer({ threadId, resourceId, skipMinimumTokenCheck: true });
    expect(alone.buffered).toBe(false);
    expect(prompts).toEqual([]);
    expect((await buffering.getContext({ threadId, resourceId })).messages.map(m => m.id)).toEqual(['b']);

    await buffering.saveMessages({
      messages: [
        {
          id: 'c',
          threadId,
          resourceId,
          role: 'user' as const,
          createdAt: new Date(T.getTime() + 5),
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'message-c-body' }] },
        },
      ],
    });
    const together = await engine.buffer({ threadId, resourceId, skipMinimumTokenCheck: true });
    expect(together.buffered).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('message-b-body');
    expect(prompts[0]).toContain('message-c-body');
    expect(prompts[0]).not.toContain('message-a-body');
    const memoryStore = await store.getStore('memory');
    const record = await memoryStore!.getObservationalMemory(threadId, resourceId);
    expect(record?.bufferedObservationChunks?.map(chunk => chunk.messageIds)).toEqual([['b', 'c']]);
  });
});
