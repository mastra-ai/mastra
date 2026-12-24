import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../agent';
import { AgentChannels } from '../channels';
import { createTool } from '../tools';
import { Mastra } from './index';

const PROTOTYPE_KEYS = ['toString', 'constructor', 'hasOwnProperty'];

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

  it.each(PROTOTYPE_KEYS)('does not find or remove unregistered entries named %s', key => {
    const mastra = new Mastra({ logger: false });

    expect(() => mastra.getAgent(key as never)).toThrow('not found');
    expect(() => mastra.getTool(key as never)).toThrow('not found');
    expect(() => mastra.getProcessor(key as never)).toThrow('not found');
    expect(() => mastra.getWorkflow(key as never)).toThrow('not found');
    expect(mastra.removeAgent(key)).toBe(false);
    expect(mastra.removeTool(key)).toBe(false);
  });

  it('rejects __proto__ as a registration key without changing the registry', () => {
    const agent = new Agent({ id: 'x', name: 'x', instructions: 'x', model: 'openai/gpt-4o' });
    const tool = createTool({ id: 'x', description: 'x', execute: async () => ({}) });
    const mastra = new Mastra({ logger: false });
    const message = '"__proto__" cannot be used as a registration key or id';

    expect(() => mastra.addAgent(agent, '__proto__')).toThrow(message);
    expect(() => mastra.addTool(tool as any, '__proto__')).toThrow(message);
    expect(() => mastra.addProcessor(makeProcessor('__proto__') as any)).toThrow(message);
    expect(() => new Mastra({ logger: false, tools: { ['__proto__']: tool } as any })).toThrow(message);
    for (const registry of [mastra.listAgents(), mastra.listTools(), mastra.listProcessors()]) {
      expect(Object.getPrototypeOf(registry)).toBe(Object.prototype);
    }
  });

  it('keeps list getters returning the live registry', () => {
    const tool = createTool({ id: 'x', description: 'x', execute: async () => ({}) });
    const mastra = new Mastra({ logger: false });
    (mastra.listTools() as any).x = tool;

    expect(mastra.getTool('x' as never)).toBe(tool);
  });
});
