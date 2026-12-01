import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { beforeEach, describe, expect, it } from 'vitest';

import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { ComputeStateSignalArgs, ComputeStateSignalResult, Processor } from '../../processors';
import { InMemoryStore } from '../../storage/mock';
import { Agent } from '../agent';
import { mastraDBMessageToSignal } from '../signals';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';

const THREAD = 'thread-1';
const RESOURCE = 'resource-1';
const target = { memory: { resource: RESOURCE, thread: { id: THREAD } }, maxSteps: 1 };

function textModel() {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      warnings: [],
    }),
  });
}

/** An agent whose one state lane is computed by `compute`; every call's args are recorded. */
function setup(memory: MockMemory, compute: (args: ComputeStateSignalArgs) => Promise<ComputeStateSignalResult>) {
  const calls: ComputeStateSignalArgs[] = [];
  const lane: Processor = {
    id: 'lane',
    computeStateSignal: async args => {
      calls.push(args);
      return compute(args);
    },
  };
  const agent = new Agent({
    id: 'lane-agent',
    name: 'lane-agent',
    instructions: 'Test',
    model: textModel(),
    memory,
    inputProcessors: [lane],
  });
  new Mastra({ agents: { laneAgent: agent }, storage: new InMemoryStore(), logger: false });
  return { agent, calls };
}

async function laneRows(memory: MockMemory) {
  const { messages } = await memory.recall({ threadId: THREAD, resourceId: RESOURCE, perPage: false });
  return messages
    .filter(message => message.role === 'signal')
    .map(message => mastraDBMessageToSignal(message))
    .filter(signal => signal.metadata?.state && (signal.metadata.state as { id?: string }).id === 'lane');
}

/** Another writer replaces the thread's `mastra` metadata, as a lost update between two servers would. */
async function replaceThreadMetadata(memory: MockMemory) {
  const thread = await memory.getThreadById({ threadId: THREAD });
  await memory.updateThread({ id: THREAD, title: thread!.title ?? '', metadata: { mastra: { other: 'writer' } } });
}

describe('state signals derive their tracking from history', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  it('keeps a title someone sets while the state signal is being computed', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE, title: 'Original' });
    const { agent } = setup(memory, async () => {
      // A rename lands after the runner loaded the thread and before the signal is saved.
      const thread = await memory.getThreadById({ threadId: THREAD });
      await memory.updateThread({ id: THREAD, title: 'Renamed by the user', metadata: thread!.metadata ?? {} });
      return { cacheKey: 'state:1', mode: 'snapshot', contents: 'state one' };
    });

    await agent.generate('hello', target);

    expect((await laneRows(memory)).map(signal => signal.contents)).toEqual(['state one']);
    expect((await memory.getThreadById({ threadId: THREAD }))?.title).toBe('Renamed by the user');
  });

  it('writes no state-signal tracking into thread metadata', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE });
    const { agent } = setup(memory, async () => ({ cacheKey: 'state:1', mode: 'snapshot', contents: 'state one' }));

    await agent.generate('hello', target);

    expect(await laneRows(memory)).toHaveLength(1);
    const thread = await memory.getThreadById({ threadId: THREAD });
    expect((thread?.metadata?.mastra as Record<string, unknown> | undefined)?.stateSignals).toBeUndefined();
  });

  it('continues the version count from the rows in history', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE });
    let state = 1;
    const { agent } = setup(memory, async () => ({
      cacheKey: `state:${state}`,
      mode: 'snapshot',
      contents: `state ${state}`,
    }));

    await agent.generate('first', target);
    await replaceThreadMetadata(memory);
    state = 2;
    await agent.generate('second', target);

    const versions = (await laneRows(memory)).map(signal => (signal.metadata!.state as { version: number }).version);
    expect(versions).toEqual([1, 2]);
  });

  it('skips unchanged state in a later run from the row in context', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE });
    const { agent, calls } = setup(memory, async () => ({
      cacheKey: 'state:same',
      mode: 'snapshot',
      contents: 'same state',
    }));

    await agent.generate('first', target);
    await replaceThreadMetadata(memory);
    await agent.generate('second', target);

    expect(await laneRows(memory)).toHaveLength(1);
    expect(calls.at(-1)?.tracking).toMatchObject({
      currentCacheKey: 'state:same',
      currentMode: 'snapshot',
      version: 1,
    });
  });

  it('restores the snapshot and deltas from storage once they leave the context window', async () => {
    const memory = new MockMemory({ options: { lastMessages: 1 } });
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE });
    const emits: ComputeStateSignalResult[] = [
      { cacheKey: 'tasks:1', mode: 'snapshot', contents: 'tasks: a', value: ['a'] },
      { cacheKey: 'tasks:2', mode: 'delta', contents: 'added b', value: ['a', 'b'], delta: { add: 'b' } },
      undefined,
    ];
    let run = 0;
    const { agent, calls } = setup(memory, async () => emits[run]);

    for (run = 0; run < emits.length; run++) {
      await agent.generate(`run ${run}`, target);
      if (run === 1) await replaceThreadMetadata(memory);
    }

    const last = calls.at(-1)!;
    expect(last.contextWindow.hasSnapshot).toBe(false);
    expect(last.lastSnapshot?.contents).toBe('tasks: a');
    expect(last.deltasSinceSnapshot.map(signal => signal.contents)).toEqual(['added b']);
    expect(last.tracking).toMatchObject({ currentCacheKey: 'tasks:2', currentMode: 'delta', version: 2 });
  });

  it('skips an unchanged external state signal without thread metadata', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE });
    const agent = new Agent({ id: 'ext', name: 'ext', instructions: 'Test', model: textModel(), memory });
    const options = { resourceId: RESOURCE, threadId: THREAD, ifIdle: { behavior: 'persist' as const } };

    const first = await agent.sendStateSignal(
      { id: 'browser', cacheKey: 'browser:v1', mode: 'snapshot', contents: 'open on example.com' },
      options,
    );
    if (first.skipped) throw new Error('expected the first state signal to be sent');
    await first.persisted;
    await replaceThreadMetadata(memory);

    await expect(
      agent.sendStateSignal({ id: 'browser', cacheKey: 'browser:v1', contents: 'unchanged' }, options),
    ).resolves.toEqual({ skipped: true, reason: 'unchanged' });
  });

  it('skips a repeated external state signal sent before the first one is saved', async () => {
    const memory = new MockMemory();
    await memory.createThread({ threadId: THREAD, resourceId: RESOURCE });
    const agent = new Agent({ id: 'ext', name: 'ext', instructions: 'Test', model: textModel(), memory });
    const options = { resourceId: RESOURCE, threadId: THREAD, ifIdle: { behavior: 'persist' as const } };

    const first = await agent.sendStateSignal(
      { id: 'browser', cacheKey: 'browser:v1', mode: 'snapshot', contents: 'open on example.com' },
      options,
    );
    if (first.skipped) throw new Error('expected the first state signal to be sent');
    const second = agent.sendStateSignal({ id: 'browser', cacheKey: 'browser:v1', contents: 'unchanged' }, options);
    await expect(second).resolves.toEqual({ skipped: true, reason: 'unchanged' });
    await first.persisted;
  });
});
