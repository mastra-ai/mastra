import { convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { AISDKV5LanguageModel } from '../../llm/model/aisdk/v5/model';
import { Mastra } from '../../mastra';
import type { Processor } from '../../processors';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';

/**
 * Story: provider schema compat changes tool schemas only where the agent's model would reject them,
 * for example removing a JavaScript-only regex OpenAI cannot read. `toolSchemaCompat: false` sends
 * every tool the agent offers with its own schema.
 */

type SentTool = { name: string; inputSchema: { required?: string[]; properties?: Record<string, unknown> } };

function openAIModel(sent: SentTool[][]) {
  return new AISDKV5LanguageModel({
    specificationVersion: 'v2',
    provider: 'openai.responses',
    modelId: 'gpt-6-luna',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('not used');
    },
    doStream: async options => {
      sent.push((options.tools ?? []) as SentTool[]);
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: 'gpt-6-luna', timestamp: new Date(0) },
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Done' },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

const searchTool = (id: string) =>
  createTool({
    id,
    description: 'Search pages',
    inputSchema: z.object({
      query: z.string().min(1),
      section: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      // `\p{...}` is JavaScript regex syntax OpenAI rejects with or without strict mode.
      tag: z
        .string()
        .regex(/^\p{L}+$/u)
        .optional(),
    }),
    execute: async () => ({ ok: true }),
  });

/** Adds a tool during the step, the way ToolSearchProcessor loads tools. */
const addsToolProcessor: Processor = {
  id: 'adds-tool',
  processInputStep: async ({ tools }) => ({ tools: { ...tools, loaded: searchTool('loaded') } }),
};

async function sentTools(config: { toolSchemaCompat?: boolean }, durable = false) {
  const sent: SentTool[][] = [];
  const baseAgent = new Agent({
    id: 'opt-out-agent',
    name: 'Opt-out Agent',
    instructions: 'Search when asked',
    model: openAIModel(sent),
    tools: { assigned: searchTool('assigned') },
    inputProcessors: [addsToolProcessor],
    ...config,
  });
  const agent = durable ? createDurableAgent({ agent: baseAgent, pubsub: new EventEmitterPubSub() }) : baseAgent;
  if (durable) new Mastra({ agents: { agent }, logger: false });

  const options = { toolsets: { extra: { fromToolset: searchTool('from-toolset') } } };
  if (durable) {
    const run = await (agent as ReturnType<typeof createDurableAgent>).stream('find refunds', options);
    await run.output.consumeStream();
    run.cleanup();
  } else {
    await (await baseAgent.stream('find refunds', options)).consumeStream();
  }

  return Object.fromEntries(sent[0]!.map(tool => [tool.name, tool.inputSchema]));
}

describe('Agent toolSchemaCompat', () => {
  it('changes only what OpenAI rejects by default', async () => {
    const tools = await sentTools({});

    expect(tools.assigned?.required).toEqual(['query']);
    expect(tools.assigned?.properties?.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 50 });
    expect(tools.assigned?.properties?.tag).not.toHaveProperty('pattern');
  });

  it.each([
    ['agent', false],
    ['durable agent', true],
  ] as const)('%s sends every tool with its own schema when toolSchemaCompat is false', async (_kind, durable) => {
    const tools = await sentTools({ toolSchemaCompat: false }, durable);

    for (const name of ['assigned', 'fromToolset', 'loaded']) {
      expect(tools[name]?.required, name).toEqual(['query']);
      expect(tools[name]?.properties?.limit, name).toMatchObject({ type: 'integer', minimum: 1, maximum: 50 });
      expect(tools[name]?.properties?.tag, name).toMatchObject({ pattern: '^\\p{L}+$' });
    }
  });
});
