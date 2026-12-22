import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../agent';
import { AgentChannels } from '../channels';
import { createTool } from '../tools';
import { Mastra } from './index';

const PROTOTYPE_KEYS = ['toString', 'constructor', 'hasOwnProperty', '__proto__'];

const makeProcessor = (id: string) => ({
  id,
  processInput: async ({ messages }: any) => messages,
});

describe('Mastra registries with Object.prototype key names', () => {
  it.each(PROTOTYPE_KEYS)('registers and returns a processor with id %s', id => {
    const mastra = new Mastra({ logger: false });
    const processor = makeProcessor(id);
    mastra.addProcessor(processor as any);

    expect(mastra.getProcessor(id as never)).toBe(processor);
    expect(mastra.getProcessorById(id)).toBe(processor);
    expect(Object.keys(mastra.listProcessors() ?? {})).toContain(id);
  });

  it.each(PROTOTYPE_KEYS)('registers a processor passed via config under key %s', key => {
    const processor = makeProcessor('format-order');
    const mastra = new Mastra({ logger: false, processors: { [key]: processor } as any });

    expect(mastra.getProcessor(key as never)).toBe(processor);
    expect(mastra.getProcessorById('format-order')).toBe(processor);
  });

  it.each(['generate', 'stream'] as const)(
    'runs a toString processor resolved from the registry during agent.%s()',
    async method => {
      const prompts: string[] = [];
      const recordPrompt = (prompt: any[]) => {
        const user = prompt.filter(message => message.role === 'user').at(-1);
        prompts.push(user.content.map((part: any) => part.text ?? '').join(''));
      };
      const finish = {
        type: 'finish' as const,
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
      const model = new MockLanguageModelV2({
        doGenerate: async ({ prompt }) => {
          recordPrompt(prompt as any[]);
          return {
            content: [{ type: 'text', text: 'ok' }],
            finishReason: 'stop',
            usage: finish.usage,
            warnings: [],
            rawCall: { rawPrompt: null, rawSettings: {} },
          } as any;
        },
        doStream: async ({ prompt }) => {
          recordPrompt(prompt as any[]);
          return {
            stream: convertArrayToReadableStream([
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'ok' },
              { type: 'text-end', id: 't' },
              finish,
            ]),
            rawCall: { rawPrompt: null, rawSettings: {} },
          } as any;
        },
      });
      const processor = {
        id: 'toString',
        processInput: async ({ messages }: any) =>
          messages.map((message: any) =>
            message.role === 'user'
              ? {
                  ...message,
                  content: {
                    ...message.content,
                    parts: message.content.parts.map((part: any) =>
                      part.type === 'text' ? { ...part, text: part.text.toUpperCase() } : part,
                    ),
                  },
                }
              : message,
          ),
      };
      const mastra = new Mastra({ logger: false, processors: { toString: processor } as any });
      const resolved = mastra.getProcessor('toString' as never) as any;
      const agent = new Agent({
        id: 'proc-agent',
        name: 'proc-agent',
        instructions: 'x',
        model,
        inputProcessors: [resolved],
      });

      if (method === 'generate') {
        await agent.generate('hello processor');
      } else {
        const output = await agent.stream('hello processor');
        await output.consumeStream();
      }

      expect(prompts.at(-1)).toBe('HELLO PROCESSOR');
    },
  );

  it('reports a __proto__ agent from getChannels() as an own key', () => {
    const agent = new Agent({ id: '__proto__', name: 'proto', instructions: 'x', model: 'openai/gpt-4o' });
    const mastra = new Mastra({ logger: false });
    mastra.addAgent(agent, '__proto__');
    const channels = new AgentChannels({ adapters: { discord: { name: 'discord' } as any } });
    agent.setChannels(channels);

    const result = mastra.getChannels();
    expect(Object.keys(result)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toBe(channels);
  });

  it.each(['toString', 'inputSchema'])(
    'rejects a dynamic workflow referencing unregistered tool id %s',
    async toolId => {
      const tool = createTool({
        id: 'registered-tool',
        description: 'x',
        inputSchema: z.object({}),
        execute: async () => ({}),
      });
      const mastra = new Mastra({ logger: false, tools: { 'registered-tool': tool } as any });

      await expect(
        mastra.addDynamicWorkflow({
          id: `wf-${toolId}`,
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: {} },
          graph: [{ type: 'tool', id: 'step', toolId }],
        } as any),
      ).rejects.toThrow(`declares toolId "${toolId}" which is not a registered tool`);
      expect(Object.keys(mastra.listWorkflows())).not.toContain(`wf-${toolId}`);
    },
  );

  it.each(PROTOTYPE_KEYS)('registers agents and tools under key %s', key => {
    const agent = new Agent({ id: key, name: key, instructions: 'x', model: 'openai/gpt-4o' });
    const tool = createTool({ id: key, description: 'x', execute: async () => ({}) });
    const mastra = new Mastra({ logger: false });
    mastra.addAgent(agent, key);
    mastra.addTool(tool as any, key);

    expect(mastra.getAgent(key as never)).toBe(agent);
    expect(mastra.getTool(key as never)).toBe(tool);
  });

  it('keeps list getters spreadable records', () => {
    const mastra = new Mastra({ logger: false });
    mastra.addProcessor(makeProcessor('toString') as any);
    const spread = { ...mastra.listProcessors() };
    expect(Object.keys(spread)).toEqual(['toString']);
  });

  it('keeps list getters returning ordinary objects', () => {
    const agent = new Agent({ id: 'x', name: 'x', instructions: 'x', model: 'openai/gpt-4o' });
    const tool = createTool({ id: 'x', description: 'x', execute: async () => ({}) });
    const mastra = new Mastra({ logger: false });
    mastra.addAgent(agent, 'x');
    mastra.addTool(tool as any, 'x');
    mastra.addProcessor(makeProcessor('x') as any);

    for (const record of [mastra.listAgents(), mastra.listTools(), mastra.listProcessors()] as any[]) {
      expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      expect(record.hasOwnProperty('x')).toBe(true);
      expect(record.hasOwnProperty('toString')).toBe(false);
      expect(String(record)).toBe('[object Object]');
    }
  });

  it('lists a __proto__ entry as an own key on an ordinary object', () => {
    const mastra = new Mastra({ logger: false });
    const processor = makeProcessor('__proto__');
    mastra.addProcessor(processor as any);
    const listed = mastra.listProcessors() as any;

    expect(Object.getPrototypeOf(listed)).toBe(Object.prototype);
    expect(Object.hasOwn(listed, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(listed, '__proto__')?.value).toBe(processor);
  });
});
