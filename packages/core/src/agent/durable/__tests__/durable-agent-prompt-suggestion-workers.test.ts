/**
 * The process that starts a durable run may only hold its stream: another one runs the steps and ends the run.
 * That worker did not see the run's options, yet the user still gets the suggested next prompt.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { getThreadPromptSuggestion } from '../../../memory/types';
import { InMemoryStore } from '../../../storage';
import { Agent } from '../../agent';
import type { AgentExecutionOptions } from '../../agent.types';

class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

/** Gives each host its own bus identity, as separate processes have. */
function connect(broker: SerializingPubSub): SerializingPubSub {
  const connection: SerializingPubSub = new Proxy(broker, {
    get(target, key) {
      if (key === '__rawBus') return () => connection;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return connection;
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function textModel(text: string) {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      finishReason: 'stop' as const,
      usage,
      content: [{ type: 'text' as const, text }],
    }),
    doStream: async () => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start' as const, warnings: [] },
        { type: 'text-start' as const, id: 't' },
        { type: 'text-delta' as const, id: 't', delta: text },
        { type: 'text-end' as const, id: 't' },
        { type: 'finish' as const, finishReason: 'stop' as const, usage },
      ]),
    }),
  });
}

describe('a prompt suggestion for a run that a worker process ends', () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** A process that streams runs but runs no steps, and a worker that runs them. */
  async function startHosts(defaultOptions: AgentExecutionOptions) {
    // Storage that servers share, as Postgres is, so the thread is held through its row there.
    const storage = new InMemoryStore();
    Object.defineProperty(storage.stores.memory, '__inMemoryDb', { value: undefined });
    Object.defineProperty(storage.stores.memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
    Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
    const broker = new SerializingPubSub();
    const cache = new InMemoryServerCache();
    const memory = new MockMemory({ storage });
    const host = (options: { workers?: false } = {}) => {
      const agent = new Agent({
        id: 'planner',
        name: 'Planner',
        instructions: 'You plan trips.',
        model: textModel('Do you want the 2-day or the 3-day itinerary?'),
        memory,
        defaultOptions,
        durable: { executionEngine: 'evented' as const },
      });
      const mastra = new Mastra({
        agents: { planner: agent },
        storage,
        pubsub: connect(broker),
        cache,
        logger: false,
        ...options,
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const web = host({ workers: false }).getAgent('planner');
    await host().startWorkers();
    const saved = async () => getThreadPromptSuggestion((await memory.getThreadById({ threadId: 'trip' }))?.metadata);
    return { web, saved };
  }

  const memory = { thread: 'trip', resource: 'traveller' };

  it("is saved and pushed with the settings of the agent's defaults", async () => {
    const suggestionModel = textModel('The 3-day one');
    const { web, saved } = await startHosts({ suggestNextPrompt: { model: suggestionModel } });
    const subscription = await web.subscribeToThread({ threadId: 'trip', resourceId: 'traveller' });
    cleanup.push(() => subscription.unsubscribe());
    const pushed = (async () => {
      for await (const chunk of subscription.stream) if (chunk.type === 'data-prompt-suggestion') return chunk;
    })();

    const output = await web.stream('Plan a weekend in Lisbon.', { memory });
    await output.consumeStream();

    expect(await pushed).toMatchObject({ runId: output.runId, data: { threadId: 'trip', text: 'The 3-day one' } });
    expect((await saved())?.text).toBe('The 3-day one');
  });

  it('is not made when the run turned it off', async () => {
    const suggestionModel = textModel('The 3-day one');
    const { web, saved } = await startHosts({ suggestNextPrompt: { model: suggestionModel } });

    const output = await web.stream('Plan a weekend in Lisbon.', { memory, suggestNextPrompt: false });
    await output.consumeStream();
    await new Promise(resolve => setTimeout(resolve, 200));

    expect(suggestionModel.doGenerateCalls).toHaveLength(0);
    expect(await saved()).toBeUndefined();
  });

  it('does not make the next message wait for it', async () => {
    const stop: Array<() => void> = [];
    const slowModel = new MockLanguageModelV2({
      doGenerate: () => new Promise((_, reject) => stop.push(() => reject(new Error('stopped by the test')))),
    });
    const { web } = await startHosts({ suggestNextPrompt: { model: slowModel } });
    // Before the hosts shut down, since a shutdown waits for the runs still ending.
    cleanup.push(() => stop.forEach(end => end()));

    const first = await web.stream('Plan a weekend in Lisbon.', { memory });
    await first.consumeStream();
    await expect.poll(() => slowModel.doGenerateCalls.length).toBe(1);

    const second = await web.stream('The 3-day one', { memory });
    await second.consumeStream();
    expect(await second.text).toBe('Do you want the 2-day or the 3-day itinerary?');
    await expect.poll(() => slowModel.doGenerateCalls.length).toBe(2);
  });
});
