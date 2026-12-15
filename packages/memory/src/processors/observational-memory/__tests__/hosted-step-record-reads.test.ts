import { MockLanguageModelV3, simulateReadableStream } from '@internal/ai-v6/test';
import { Agent, MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { MemoryRunState } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Memory } from '../../../index';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const streamOf = (chunks: unknown[]) => ({
  stream: simulateReadableStream({ chunks: [{ type: 'stream-start', warnings: [] }, ...chunks] }),
});
const finish = (reason: string) => ({ type: 'finish', finishReason: { unified: reason, raw: reason }, usage });

/**
 * Hosted memory runs the OM processor over HTTP: every step builds fresh processors with empty
 * state and no run state. Starting the turn must still read the OM record only once.
 */
it('a step with no run state reads the OM record once to start its turn', async () => {
  const toolCalls = 3;
  let step = 0;
  const actor = new MockLanguageModelV3({
    doStream: async () => {
      step++;
      if (step <= toolCalls) {
        return streamOf([
          { type: 'tool-call', toolCallId: `c${step}`, toolName: 'lookup', input: JSON.stringify({ n: step }) },
          finish('tool-calls'),
        ]) as any;
      }
      return streamOf([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'done' },
        { type: 'text-end', id: 't' },
        finish('stop'),
      ]) as any;
    },
  });
  const lookup = createTool({
    id: 'lookup',
    description: 'Look up item n.',
    inputSchema: z.object({ n: z.number() }),
    execute: async ({ n }) => `RESULT-${n}`,
  });
  const store = new InMemoryStore();
  const storage = (await store.getStore('memory'))!;
  const memory = new Memory({
    storage: store,
    options: {
      observationalMemory: {
        model: actor as any,
        observation: { messageTokens: 100_000, bufferTokens: false },
        reflection: { observationTokens: 200_000 },
      },
    },
  });
  const getInputProcessors = memory.getInputProcessors.bind(memory);
  (memory as any).getInputProcessors = async (...args: any[]) =>
    (await getInputProcessors(...args)).map((processor: any) =>
      processor.id !== 'observational-memory'
        ? processor
        : {
            ...processor,
            processInputStep: async (stepArgs: any) => {
              const fresh = (await getInputProcessors(...args)).find((p: any) => p.id === 'observational-memory')!;
              const memoryContext = stepArgs.requestContext.get('MastraMemory');
              const requestContext = new RequestContext();
              requestContext.set('MastraMemory', {
                thread: memoryContext.thread,
                resourceId: memoryContext.resourceId,
              });
              return fresh.processInputStep!({ ...stepArgs, state: {}, requestContext });
            },
          },
    );

  const readsPerStep: number[] = [];
  const read = storage.getObservationalMemory.bind(storage);
  vi.spyOn(storage, 'getObservationalMemory').mockImplementation(async (...args) => {
    readsPerStep[step] = (readsPerStep[step] ?? 0) + 1;
    return read(...args);
  });

  const agent = new Agent({ id: 'a', name: 'a', instructions: 'x', model: actor as any, tools: { lookup }, memory });
  const out = await agent.stream('look up items', { memory: { thread: 't1', resource: 'r1' }, maxSteps: 5 });
  for await (const _ of out.fullStream as AsyncIterable<unknown>);

  // Index i counts the reads made before model call i + 1; step 0 also creates the record.
  expect(readsPerStep.slice(1, toolCalls + 1)).toEqual([1, 1, 1]);
});

/**
 * The context load reuses the record the turn start just read. A run's state outlives a turn, so a
 * turn that starts after an observation commits must load messages from the committed boundary,
 * not from a record cached by an earlier turn.
 */
it('a turn started after an observation commits loads messages past the committed boundary', async () => {
  const store = new InMemoryStore();
  const storage = (await store.getStore('memory'))!;
  const memory = new Memory({
    storage: store,
    options: {
      observationalMemory: {
        model: 'openai/gpt-4o-mini',
        observation: { messageTokens: 100_000, bufferTokens: false },
        reflection: { observationTokens: 200_000 },
      },
    },
  });
  await storage.saveThread({
    thread: { id: 't1', resourceId: 'r1', title: 't', createdAt: new Date(0), updatedAt: new Date(0) },
  });
  const message = (n: number): MastraDBMessage => ({
    id: `m${n}`,
    role: 'user',
    threadId: 't1',
    resourceId: 'r1',
    createdAt: new Date(n * 1_000),
    content: { format: 2, parts: [{ type: 'text', text: `message ${n}` }] },
  });
  await storage.saveMessages({ messages: [1, 2, 3, 4].map(message) });
  // Like a database, return a copy: the in-memory store hands out the stored object itself.
  const read = storage.getObservationalMemory.bind(storage);
  vi.spyOn(storage, 'getObservationalMemory').mockImplementation(async (...args) =>
    structuredClone(await read(...args)),
  );

  const engine = (await memory.omEngine)!;
  const runState = new MemoryRunState({ memory, threadId: 't1', resourceId: 'r1' });
  const startTurn = async () => {
    const turn = engine.beginTurn({ threadId: 't1', resourceId: 'r1', messageList: new MessageList() });
    const context = await turn.start(memory, runState);
    return context.messages.map(m => m.id);
  };

  const record = await engine.getOrCreateRecord('t1', 'r1');
  expect(await startTurn()).toEqual(['m1', 'm2', 'm3', 'm4']);

  await storage.updateActiveObservations({
    id: record.id,
    observations: 'observed messages 1 and 2',
    tokenCount: 10,
    lastObservedAt: new Date(2_000),
    observedMessageIds: ['m1', 'm2'],
  });
  await storage.saveMessages({ messages: [5, 6].map(message) });

  // A record cached by the first turn would have no boundary and load the observed messages again.
  expect(await startTurn()).toEqual(['m3', 'm4', 'm5', 'm6']);
});
