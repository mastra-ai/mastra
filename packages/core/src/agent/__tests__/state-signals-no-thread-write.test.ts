import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { ComputeStateSignalArgs, ComputeStateSignalResult, Processor } from '../../processors';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createSignal, mastraDBMessageToSignal } from '../signals';

const threadId = 'thread-1';
const resourceId = 'resource-1';
const stateId = 'lane';
const target = { memory: { resource: resourceId, thread: { id: threadId } } };

type Step = (args: ComputeStateSignalArgs) => Promise<ComputeStateSignalResult> | ComputeStateSignalResult;

/** A state-signal lane whose output each step comes from `steps[stepNumber]`. */
function lane(steps: Step[]): Processor {
  return {
    id: stateId,
    computeStateSignal: args => steps[args.stepNumber]?.(args),
  } as Processor;
}

/** The model calls `next` for `toolSteps` steps, then answers. */
function setup(memory: MockMemory, processor: Processor, toolSteps: number) {
  let call = 0;
  const model = new MockLanguageModelV2({
    doGenerate: async () => {
      call++;
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      if (call <= toolSteps) {
        return {
          content: [{ type: 'tool-call', toolCallId: `c${call}`, toolName: 'next', input: '{}' }],
          finishReason: 'tool-calls',
          usage,
          warnings: [],
        };
      }
      return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] };
    },
  });
  const next = createTool({ id: 'next', description: 'next', inputSchema: z.object({}), execute: async () => 'ok' });
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'test',
    model,
    tools: { next },
    memory,
    inputProcessors: [processor],
  });
  new Mastra({ agents: { agent }, storage: new InMemoryStore(), logger: false });
  return agent;
}

const snapshot = (cacheKey: string) => ({ cacheKey, mode: 'snapshot' as const, contents: `state ${cacheKey}` });
const delta = (cacheKey: string) => ({ cacheKey, mode: 'delta' as const, contents: `change ${cacheKey}` });

/** Stores a lane row in the thread's history, as an earlier run would have. */
async function storeRow(
  memory: MockMemory,
  row: { cacheKey: string; mode: 'snapshot' | 'delta'; version: number; createdAt: string },
) {
  const signal = createSignal({
    type: 'state',
    tagName: 'state',
    contents: `${row.mode} ${row.cacheKey}`,
    createdAt: row.createdAt,
    metadata: { state: { id: stateId, threadId, cacheKey: row.cacheKey, mode: row.mode, version: row.version } },
  });
  const store = (await memory.storage.getStore('memory'))!;
  await store.saveMessages({ messages: [signal.toDBMessage({ threadId, resourceId })] });
}

async function laneRows(memory: MockMemory) {
  const { messages } = await memory.recall({ threadId, resourceId });
  return messages
    .filter(message => message.role === 'signal')
    .map(message => mastraDBMessageToSignal(message))
    .filter(signal => signal.type === 'state' && signal.metadata?.state?.id === stateId)
    .map(signal => {
      const state = signal.metadata!.state as { cacheKey: string; mode: string; version: number };
      return `${state.mode} ${state.cacheKey} v${state.version}`;
    });
}

describe('state signals and the thread', () => {
  it('keeps a rename made while a state signal is being computed', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId, resourceId, title: 'Original' });
    // A rename lands after the run read the thread and before the state signal is stored.
    const renameThenEmit: Step = async () => {
      const thread = (await memory.getThreadById({ threadId }))!;
      await memory.updateThread({ id: threadId, title: 'Renamed', metadata: thread.metadata ?? {} });
      return snapshot('a');
    };
    const agent = setup(memory, lane([renameThenEmit]), 0);

    await agent.generate('hi', target);

    expect(await laneRows(memory)).toEqual(['snapshot a v1']);
    const thread = await memory.getThreadById({ threadId });
    expect(thread?.title).toBe('Renamed');
    expect((thread?.metadata?.mastra as Record<string, unknown> | undefined)?.stateSignals).toBeUndefined();
  });

  it('skips a value the newest lane row in the context window already shows', async () => {
    const memory = new MockMemory();
    // Thread metadata from older versions names a different current value; the window wins.
    await memory.createThread({
      threadId,
      resourceId,
      title: 'Thread',
      metadata: { mastra: { stateSignals: { [stateId]: { currentCacheKey: 'other', version: 7 } } } },
    });
    await storeRow(memory, { cacheKey: 'a', mode: 'snapshot', version: 1, createdAt: '2026-01-01T00:00:00.000Z' });
    const agent = setup(memory, lane([() => snapshot('a'), () => snapshot('a')]), 1);

    await agent.generate('hi', target);

    expect(await laneRows(memory)).toEqual(['snapshot a v1']);
  });

  it('continues the version from the newest lane row in the context window', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId, resourceId, title: 'Thread' });
    await storeRow(memory, { cacheKey: 'a', mode: 'snapshot', version: 1, createdAt: '2026-01-01T00:00:00.000Z' });
    await storeRow(memory, { cacheKey: 'b', mode: 'delta', version: 2, createdAt: '2026-01-01T00:00:01.000Z' });
    const agent = setup(memory, lane([() => delta('c'), () => delta('d')]), 1);

    await agent.generate('hi', target);

    expect(await laneRows(memory)).toEqual(['snapshot a v1', 'delta b v2', 'delta c v3', 'delta d v4']);
  });

  it('hands computeStateSignal the newest lane row in the window as tracking', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId, resourceId, title: 'Thread' });
    await storeRow(memory, { cacheKey: 'a', mode: 'snapshot', version: 1, createdAt: '2026-01-01T00:00:00.000Z' });
    await storeRow(memory, { cacheKey: 'b', mode: 'delta', version: 2, createdAt: '2026-01-01T00:00:01.000Z' });
    const seen: unknown[] = [];
    const agent = setup(
      memory,
      lane([
        args => {
          seen.push(args.tracking);
          return undefined;
        },
      ]),
      0,
    );

    await agent.generate('hi', target);

    expect(seen).toEqual([
      expect.objectContaining({
        currentCacheKey: 'b',
        currentMode: 'delta',
        version: 2,
        updatedAt: '2026-01-01T00:00:01.000Z',
      }),
    ]);
  });
});
