/**
 * A processor can remove a tool from a model step. The worker that runs the tool step rebuilds the agent's
 * tools without running that processor, so it must not run a removed tool the model named anyway.
 */
import type { LanguageModelV2, LanguageModelV2Prompt, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { ToolSearchProcessor } from '../../../processors/processors/tool-search';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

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

const agentTools = ['find_invoice', 'delete_invoice', 'find_invoice', 'delete_invoice'];
const searchedTools = ['load_tool', 'delete_invoice', 'find_invoice', 'delete_invoice'];

describe('a tool a processor removed from the step, on the evented engine', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  const hosts = [
    ['one process', true, 0],
    ['the starting process and 1 worker', true, 1],
    ['the starting process and 2 workers', true, 2],
    ['2 workers', false, 2],
    ['3 workers', false, 3],
  ] as const;

  it.each([
    ...hosts.map(host => ['of the agent', agentTools, ...host] as const),
    ...hosts.map(host => ['another processor loaded', searchedTools, ...host] as const),
  ])('%s does not run (%s, %s)', async (_tool, calledTools, _hosts, starterRunsWorkers, workers) => {
    const storage = new InMemoryStore();
    const broker = new SerializingPubSub();
    const cache = new InMemoryServerCache();
    const executed: string[] = [];
    let lastPrompt: LanguageModelV2Prompt = [];

    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }: { prompt: LanguageModelV2Prompt }) => {
        lastPrompt = prompt;
        const step = prompt.filter(message => message.role === 'tool').length;
        const toolName = calledTools[step];
        const parts: LanguageModelV2StreamPart[] = toolName
          ? [
              {
                type: 'tool-call',
                toolCallId: `call-${step}`,
                toolName,
                input: JSON.stringify(toolName === 'load_tool' ? { toolName: 'delete_invoice' } : { id: '1' }),
              },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Done.' },
              { type: 'text-end', id: 't' },
            ];
        return {
          stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            ...parts,
            {
              type: 'finish',
              finishReason: toolName ? 'tool-calls' : 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    }) as unknown as LanguageModelV2;

    const tool = (id: string) =>
      createTool({
        id,
        description: id,
        inputSchema: z.object({ id: z.string() }),
        execute: async () => {
          executed.push(id);
          return { ok: true };
        },
      });

    const instance = (options: { workers?: false } = {}) => {
      const agent = new Agent({
        id: 'billing',
        name: 'Billing',
        instructions: 'Find invoices.',
        model,
        tools: {
          find_invoice: tool('find_invoice'),
          ...(calledTools === agentTools ? { delete_invoice: tool('delete_invoice') } : {}),
        },
        inputProcessors: [
          ...(calledTools === searchedTools
            ? [new ToolSearchProcessor({ tools: { delete_invoice: tool('delete_invoice') } })]
            : []),
          {
            id: 'remove-delete',
            processInputStep: ({ tools }) => {
              const { delete_invoice: _removed, ...rest } = tools ?? {};
              return { tools: rest };
            },
          },
        ],
        durable: { executionEngine: 'evented' as const },
      });
      const mastra = new Mastra({
        agents: { billing: agent },
        storage,
        pubsub: connect(broker),
        cache,
        logger: false,
        ...options,
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };

    const starter = instance(starterRunsWorkers ? {} : { workers: false });
    if (starterRunsWorkers) await starter.startWorkers();
    for (let i = 0; i < workers; i++) await instance().startWorkers();

    const output = await starter.getAgent('billing').stream('Find invoice 1', { maxSteps: calledTools.length + 1 });
    for await (const _chunk of output.fullStream);

    expect(await output.text).toBe('Done.');
    if (calledTools === searchedTools) {
      const loadResult = lastPrompt
        .flatMap(message => (message.role === 'tool' ? message.content : []))
        .find(part => part.toolName === 'load_tool');
      expect(loadResult?.output).toMatchObject({ type: 'json', value: { success: true } });
    }
    expect(executed).toEqual(calledTools.filter(name => name === 'find_invoice'));
    const prompt = JSON.stringify(lastPrompt);
    expect(prompt).toMatch(/delete_invoice[^.]* not found/);
    expect(prompt).not.toMatch(/Available tools: [^.]*delete_invoice/);
  });
});
