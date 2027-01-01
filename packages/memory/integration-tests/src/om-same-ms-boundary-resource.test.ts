/**
 * #27261, resource scope: the resource-scoped observation strategy loaded each thread's candidates from
 * `lastObservedAt + 1ms`, so a message saved in the boundary's own millisecond after the observed one never
 * reached the observer. Real Memory + a real LibSQL file; two messages share one `createdAt`.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { afterEach, describe, expect, it } from 'vitest';

const T = new Date('2026-01-01T10:00:00.000Z');
const resourceId = 'resource-27261-rs';

describe('#27261 same-millisecond boundary, resource scope (real LibSQL)', () => {
  let dir: string;

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run() {
    const threadId = `thread-rs-${randomUUID()}`;
    dir = await mkdtemp(join(tmpdir(), 'om-27261-rs-'));
    const store = new LibSQLStore({ id: 'om-27261-rs', url: `file:${join(dir, 'mastra.db')}` });
    const prompts: string[] = [];
    let text = '';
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
    const memory = new Memory({
      storage: store,
      options: {
        lastMessages: 10,
        observationalMemory: {
          enabled: true,
          scope: 'resource',
          observation: { model: observer as never, messageTokens: 1, bufferTokens: false },
          reflection: { model: 'openai/gpt-4o-mini', observationTokens: 1_000_000 },
        },
      },
    });
    const siblingId = `${threadId}-sibling`;
    text = `<observations>\n<thread id="${threadId}">\nDate: Jan 1, 2026\n* 🔴 (10:00) user asked something\n</thread>\n<thread id="${siblingId}">\nDate: Jan 1, 2026\n* 🔴 (10:00) sibling asked something\n</thread>\n</observations>`;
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
    // A sibling thread holds the tied pair: `a` was observed, `b` was saved in the same millisecond after it.
    await memory.saveThread({
      thread: {
        id: siblingId,
        resourceId,
        title: 's',
        createdAt: new Date(T.getTime() - 1000),
        updatedAt: T,
        metadata: { mastra: { om: { lastObservedAt: T.toISOString() } } },
      },
    });
    await memory.saveMessages({
      messages: ['a', 'b'].map(id => ({
        id,
        threadId: siblingId,
        resourceId,
        role: 'user' as const,
        createdAt: T,
        content: {
          format: 2 as const,
          parts: [{ type: 'text' as const, text: `message-${id}-body ${'filler '.repeat(200)}` }],
        },
      })),
    });
    await memory.saveMessages({
      messages: [
        {
          id: 'c',
          threadId,
          resourceId,
          role: 'user' as const,
          createdAt: new Date(T.getTime() + 5000),
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'message-c-body' }] },
        },
      ],
    });
    const engine = (await memory.omEngine)!;
    const record = await engine.getOrCreateRecord(threadId, resourceId);
    const memoryStore = await store.getStore('memory');
    await memoryStore!.updateActiveObservations({
      id: record.id,
      observations: '* observed a',
      tokenCount: 10,
      lastObservedAt: T,
      observedMessageIds: ['a'],
    });
    // The sibling holds the largest unobserved text, so the strategy picks it as the thread to observe.
    // Pass only the live turn's message, as the processor does: the sibling thread is then loaded by the strategy itself.
    const live = (await memory.recall({ threadId, resourceId })).messages;
    await engine.observe({ threadId, resourceId, messages: live, force: true });
    return prompts.join('');
  }

  it('observes a sibling thread tied message, not the observed one', async () => {
    const p = await run();
    expect(p).toContain('message-b-body');
    expect(p).not.toContain('message-a-body');
  });
});
