/**
 * `ToolSearchProcessor` adds its tools while a model step runs. On the evented engine the worker
 * that runs a tool step is often not the one that ran the model step that called it, so that worker
 * has to rebuild `search_tools`, `load_tool` and the loaded tools itself (#33086).
 */
import type { LanguageModelV2, LanguageModelV2Prompt, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { ToolSearchProcessor } from '../../../processors';
import type { InputProcessor } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

/** A real broker sends events as JSON; `EventEmitterPubSub` alone would share objects between instances. */
class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: Parameters<EventEmitterPubSub['publish']>[1]) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

/**
 * One host's connection to the shared broker. Instances on the same bus object hand steps back to the one
 * that started the run, which separate processes cannot do, so each host needs a bus identity of its own.
 */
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

/** Observational memory saves the previous step's response this way before the next model step. */
const drainResponse: InputProcessor = {
  id: 'drain-response',
  processInputStep: ({ messageList }) => {
    const saved = messageList.clear.response.db();
    if (saved.length > 0) messageList.add(saved, 'memory');
  },
};

/** Once observed, the saved response also leaves the live context; a restored list then knows it only by id. */
const pruneResponse = (memory: MockMemory): InputProcessor => ({
  id: 'prune-response',
  processInputStep: async ({ messageList }) => {
    const saved = messageList.clear.response.db();
    if (saved.length === 0) return;
    await memory.saveMessages({ messages: saved });
    messageList.add(saved, 'memory');
    messageList.removeByIds(
      saved.map(message => message.id),
      { pruned: true },
    );
  },
});

const call = (id: string, toolName: string, input: object): LanguageModelV2StreamPart => ({
  type: 'tool-call',
  toolCallId: id,
  toolName,
  input: JSON.stringify(input),
});

const steps: LanguageModelV2StreamPart[][] = [
  [call('call-1', 'search_tools', { query: 'weather' })],
  [call('call-2', 'load_tool', { toolName: 'get_weather' })],
  [call('call-3', 'get_weather', { city: 'Oslo' })],
  [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'Sunny.' },
    { type: 'text-end', id: 't' },
  ],
];

describe('ToolSearchProcessor on the evented engine', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  async function run(
    storageMode: 'in-memory' | 'context',
    workers: number,
    { starterRunsWorkers = workers === 0, drain = false, prune = false } = {},
  ) {
    const storage = new InMemoryStore();
    const broker = new SerializingPubSub();
    const cache = new InMemoryServerCache();
    const offered: string[][] = [];
    const executed: string[] = [];
    const toolResults: number[] = [];

    const model = new MockLanguageModelV2({
      doStream: async ({ prompt, tools }: { prompt: LanguageModelV2Prompt; tools?: Array<{ name: string }> }) => {
        offered.push((tools ?? []).map(tool => tool.name).sort());
        toolResults.push(prompt.filter(message => message.role === 'tool').length);
        const parts = steps[offered.length - 1]!;
        return {
          stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            ...parts,
            {
              type: 'finish',
              finishReason: parts.some(part => part.type === 'tool-call') ? 'tool-calls' : 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    }) as unknown as LanguageModelV2;

    const memory = new MockMemory({ storage });
    const instance = (host: string, options: { workers?: false } = {}) => {
      const agent = new Agent({
        id: 'searcher',
        name: 'Searcher',
        instructions: 'Find a tool.',
        model,
        ...(prune ? { memory } : {}),
        inputProcessors: [
          ...(drain ? [drainResponse] : []),
          ...(prune ? [pruneResponse(memory)] : []),
          new ToolSearchProcessor({
            storage: storageMode,
            ttl: 0,
            tools: {
              get_weather: createTool({
                id: 'get_weather',
                description: 'Get the weather for a city',
                inputSchema: z.object({ city: z.string() }),
                execute: async ({ city }) => {
                  executed.push(`${host}:${city}`);
                  return { weather: 'sunny' };
                },
              }),
            },
          }),
        ],
        durable: { executionEngine: 'evented' as const },
      });
      const mastra = new Mastra({
        agents: { searcher: agent },
        storage,
        pubsub: connect(broker),
        cache,
        logger: false,
        ...options,
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };

    const starter = instance('starter', starterRunsWorkers ? {} : { workers: false });
    if (starterRunsWorkers) await starter.startWorkers();
    for (let i = 1; i <= workers; i++) await instance(`w${i}`).startWorkers();

    const output = await starter.getAgent('searcher').stream('Weather in Oslo?', {
      maxSteps: steps.length,
      ...(prune ? { memory: { thread: 'thread-1', resource: 'user-1' } } : {}),
    });
    const errors: string[] = [];
    for await (const chunk of output.fullStream) {
      if (chunk.type === 'tool-error') errors.push(`${chunk.payload.toolName}: ${String(chunk.payload.error)}`);
    }
    return { errors, text: await output.text, calls: executed.length, offered, toolResults };
  }

  const meta = ['load_tool', 'search_tools'];
  const expected = {
    errors: [],
    text: 'Sunny.',
    calls: 1,
    offered: [meta, meta, ['get_weather', ...meta], ['get_weather', ...meta]],
    toolResults: [0, 1, 2, 3],
  };

  describe.each(['in-memory', 'context'] as const)('storage: %s', storageMode => {
    it.each([
      ['one process', 0],
      ['two workers', 2],
      ['three workers', 3],
    ])('finds and runs a loaded tool with %s', async (_name, workers) => {
      expect(await run(storageMode, workers)).toEqual(expected);
    });

    it.each([1, 2, 3])(
      'finds and runs a loaded tool when the starting process shares steps with %i workers',
      async workers => {
        expect(await run(storageMode, workers, { starterRunsWorkers: true })).toEqual(expected);
      },
    );

    it.each([2, 3])('keeps a loaded tool after memory saved the response, with %i workers', async workers => {
      expect(await run(storageMode, workers, { drain: true })).toEqual(expected);
    });
  });

  it.each([0, 2, 3])('keeps a loaded tool after memory pruned the load_tool result, with %i workers', async workers => {
    expect(await run('in-memory', workers, { prune: true })).toEqual({ ...expected, toolResults: [0, 0, 0, 0] });
  });
});
