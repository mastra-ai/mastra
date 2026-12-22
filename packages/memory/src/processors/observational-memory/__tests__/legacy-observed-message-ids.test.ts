import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/agent';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import type { ObservationalMemoryRecord } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { withDurableObservationCursor } from '../message-utils';
import { ObservationalMemory } from '../observational-memory';
import type { MemoryContextProvider } from '../processor';
import { ObservationalMemoryProcessor } from '../processor';

function observerModel(text: string) {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      warnings: [],
      content: [{ type: 'text', text }],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 't1' },
        { type: 'text-delta' as const, id: 't1', delta: text },
        { type: 'text-end' as const, id: 't1' },
        {
          type: 'finish' as const,
          finishReason: 'stop' as const,
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        },
      ]),
    }),
  });
}

async function storageWithThread(threadId: string, resourceId: string) {
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  await storage.saveThread({
    thread: { id: threadId, resourceId, title: 't', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
  });
  return storage;
}

/** Every read of the record hands back `{}` for observedMessageIds, as a legacy Postgres row does. */
function readObservedIdsAsObject(storage: InMemoryMemory) {
  const read = storage.getObservationalMemory.bind(storage);
  vi.spyOn(storage, 'getObservationalMemory').mockImplementation(async (...args) => {
    const record = await read(...args);
    return record ? { ...record, observedMessageIds: {} as any } : record;
  });
}

function textMessage(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  threadId: string,
  resourceId: string,
  second: number,
): MastraDBMessage {
  return {
    id,
    role,
    content: { format: 2, parts: [{ type: 'text', text }] },
    type: 'text',
    threadId,
    resourceId,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, second)),
  };
}

// Postgres, MySQL, MSSQL and DSQL added observedMessageIds with a '{}' default,
// so older rows can come back with an object instead of an array.
describe('records whose observedMessageIds is not an array', () => {
  it('keeps the observation cursor when observedMessageIds is an object', () => {
    const record = {
      id: 'om-1',
      lastObservedAt: new Date('2026-12-01T00:00:00.000Z'),
      observedMessageIds: {},
      metadata: {},
    } as unknown as ObservationalMemoryRecord;

    const result = withDurableObservationCursor(record);

    expect(result.metadata?.__mastra_observation_cursor).toEqual({
      lastObservedAt: '2026-12-01T00:00:00.000Z',
      messageIds: [],
    });
  });

  it('observes a resource-scoped thread when the stored record has an object', async () => {
    const threadId = 'thread-legacy';
    const resourceId = 'resource-legacy';
    const storage = await storageWithThread(threadId, resourceId);
    const model = observerModel(
      `<observations>\n<thread id="${threadId}">\n* User asked about invoices\n</thread>\n</observations>`,
    );
    const om = new ObservationalMemory({
      storage,
      scope: 'resource',
      observation: { model, messageTokens: 100, bufferTokens: false },
      reflection: { model, observationTokens: 50_000 },
    });
    await om.getOrCreateRecord(threadId, resourceId);
    readObservedIdsAsObject(storage);

    const messages = Array.from({ length: 10 }, (_, i) =>
      textMessage(
        `msg-${i}`,
        i % 2 === 0 ? 'user' : 'assistant',
        `Message ${i}: `.padEnd(200, 'x'),
        threadId,
        resourceId,
        i,
      ),
    );
    const result = await om.observe({ threadId, resourceId, messages });

    expect(result.observed).toBe(true);
    expect(result.record.activeObservations).toContain('User asked about invoices');
  });

  it('finishes a turn step that observes when the re-read record has an object', async () => {
    const threadId = 'thread-legacy-step';
    const resourceId = 'resource-legacy-step';
    const storage = await storageWithThread(threadId, resourceId);
    const model = observerModel('<observations>\n* User asked about invoices\n</observations>');
    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      observation: { model, messageTokens: 100, bufferTokens: false },
      reflection: { model, observationTokens: 50_000 },
    });
    await om.getOrCreateRecord(threadId, resourceId);
    readObservedIdsAsObject(storage);

    const memoryProvider: MemoryContextProvider = {
      getContext: async () => ({
        systemMessage: undefined,
        messages: [],
        hasObservations: false,
        omRecord: null,
        continuationMessage: undefined,
        otherThreadsContext: undefined,
      }),
      persistMessages: async () => {},
    };
    const processor = new ObservationalMemoryProcessor(om, memoryProvider);
    const messageList = new MessageList({ threadId, resourceId });
    for (let i = 0; i < 10; i++) {
      const role = i % 2 === 0 ? 'user' : 'assistant';
      messageList.add(
        textMessage(`msg-${i}`, role, `Message ${i}: `.padEnd(200, 'x'), threadId, resourceId, i),
        i === 9 ? 'input' : 'memory',
      );
    }
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: threadId }, resourceId });

    await processor.processInputStep({
      messageList,
      messages: [],
      requestContext,
      stepNumber: 0,
      state: {},
      steps: [],
      systemMessages: [],
      model: model as any,
      retryCount: 0,
      abort: (() => {
        throw new Error('aborted');
      }) as any,
    } as any);

    const record = await om.getOrCreateRecord(threadId, resourceId);
    expect(record.activeObservations).toContain('User asked about invoices');
  });
});
