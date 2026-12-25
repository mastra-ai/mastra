/**
 * Observation markers in messages and the cursor in thread metadata hide messages from the model. They
 * must go when the observations covering those messages go. (#28872)
 */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { Memory } from '../../../index';

const threadId = 'thread';
const resourceId = 'resource';
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 9, minute));
const TURNS = ['Plan Rome.', 'Day 1 Colosseum.', 'Day 3 in Florence.', 'Done.'];

async function setup(scope: 'thread' | 'resource', state: { marker?: boolean; cursor?: boolean }) {
  const prompts: any[][] = [];
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 't' });
            controller.enqueue({ type: 'text-delta', id: 't', delta: 'ok' });
            controller.enqueue({ type: 'text-end', id: 't' });
            controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
            controller.close();
          },
        }),
      };
    },
  });
  const storage = new InMemoryStore();
  const store = (await storage.getStore('memory'))!;
  const memory = new Memory({
    storage,
    options: {
      lastMessages: 20,
      observationalMemory: { model, scope, observation: { messageTokens: 100_000, bufferTokens: false } },
    },
  });
  const agent = new Agent({ id: 'a', name: 'a', instructions: 'Answer.', model, memory });

  const cursor = { createdAt: at(4).toISOString(), id: 'm3' };
  await memory.saveThread({
    thread: {
      id: threadId,
      resourceId,
      title: 't',
      createdAt: at(0),
      updatedAt: at(0),
      metadata: setThreadOMMetadata(
        {},
        { currentTask: 'Plan the trip', ...(state.cursor ? { lastObservedMessageCursor: cursor } : {}) },
      ),
    },
  });
  const record = await store.initializeObservationalMemory({
    threadId: scope === 'thread' ? threadId : null,
    resourceId,
    scope,
    config: {},
  });
  const marker = { type: 'data-om-observation-end', data: { operationType: 'observation', recordId: record.id } };
  await memory.saveMessages({
    messages: TURNS.map((text, i) => ({
      id: `m${i}`,
      threadId,
      resourceId,
      role: i % 2 ? 'assistant' : 'user',
      createdAt: at(i + 1),
      content: { format: 2, parts: [{ type: 'text', text }, ...(state.marker && i === 3 ? [marker] : [])] },
    })) as MastraDBMessage[],
  });
  await store.updateActiveObservations({
    id: record.id,
    observations: '- Rome trip, day 3 in Florence.',
    tokenCount: 8,
    lastObservedAt: at(4),
    observedMessageIds: TURNS.map((_, i) => `m${i}`),
  });

  const promptAfter = async (thread: string) => {
    prompts.length = 0;
    const result = await agent.stream('Which city?', { memory: { thread, resource: resourceId } });
    await result.consumeStream();
    return prompts[0]!
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .flatMap(m => m.content.map((p: any) => p.text));
  };
  return { memory, store, promptAfter, om: (await memory.omEngine)! };
}

describe('observation state left outside the record', () => {
  for (const scope of ['thread', 'resource'] as const) {
    it.each([{ marker: true }, { cursor: true }, { marker: true, cursor: true }])(
      `sends the conversation again after clear() (${scope} scope, %o)`,
      async state => {
        const { om, store, promptAfter } = await setup(scope, state);
        await om.clear(threadId, resourceId);

        const thread = await store.getThreadById({ threadId });
        expect(getThreadOMMetadata(thread?.metadata)).toEqual({ currentTask: 'Plan the trip' });
        expect(await promptAfter(threadId)).toEqual([...TURNS, 'Which city?']);
      },
    );
  }

  it('repairs a thread whose record was deleted without its markers when it is cleared again', async () => {
    const { om, store, promptAfter } = await setup('thread', { marker: true, cursor: true });
    await store.clearObservationalMemory(threadId, resourceId);
    await om.clear(threadId, resourceId);
    expect(await promptAfter(threadId)).toEqual([...TURNS, 'Which city?']);
  });

  it('keeps a marker-only message that a branch starts from', async () => {
    const { memory, om, store, promptAfter } = await setup('thread', {});
    const markerOnly = (id: string, minute: number) =>
      ({
        id,
        threadId,
        resourceId,
        role: 'assistant',
        createdAt: at(minute),
        content: { format: 2, parts: [{ type: 'data-om-observation-end', data: { operationType: 'observation' } }] },
      }) as unknown as MastraDBMessage;
    await store.saveMessages({ messages: [markerOnly('fork', 5), markerOnly('unused', 6)] });
    const { thread: branch } = await memory.branchThread({ threadId, branchPointMessageId: 'fork' });

    await om.clear(threadId, resourceId);

    const { messages } = await store.listMessagesById({ messageIds: ['fork', 'unused'] });
    expect(messages.map(message => [message.id, message.content.parts])).toEqual([['fork', []]]);
    expect((await memory.recall({ threadId: branch.id, resourceId })).messages.map(message => message.id)).toContain(
      'm3',
    );
    expect(await promptAfter(branch.id)).toContain('Which city?');
    expect(await promptAfter(threadId)).toEqual([...TURNS, 'Which city?']);
  });

  it.each([{ messageFilter: { messageIds: ['m2', 'm3'] } }, { messageLimit: 2 }])(
    'copies no observations with part of a thread (%o)',
    async options => {
      const { memory, store, promptAfter } = await setup('thread', { marker: true, cursor: true });
      const { thread } = await memory.copyThread({ sourceThreadId: threadId, options });

      expect(await store.getObservationalMemory(thread.id, resourceId)).toBeNull();
      const copied = await store.getThreadById({ threadId: thread.id });
      expect(getThreadOMMetadata(copied?.metadata)).toBeUndefined();
      expect(await promptAfter(thread.id)).toEqual([...TURNS.slice(2), 'Which city?']);
      expect((await store.getObservationalMemory(threadId, resourceId))?.activeObservations).toContain('Rome');
    },
  );
});
