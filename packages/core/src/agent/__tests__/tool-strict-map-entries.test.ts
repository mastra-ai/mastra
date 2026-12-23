import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { AISDKV5LanguageModel } from '../../llm/model/aisdk/v5/model';
import { createTool } from '../../tools';
import { Agent } from '../agent';

/**
 * Story: OpenAI strict mode cannot express a map, so it is sent as `{ key, value }` entries. When the caller makes
 * an AI SDK v5 request strict, a tool built without strict gets that rewrite too, and must still receive its map.
 */
function openAIModelCalling(toolName: string, input: unknown) {
  let step = 0;
  return new AISDKV5LanguageModel({
    specificationVersion: 'v2',
    provider: 'openai.responses',
    modelId: 'gpt-5.4-mini',
    supportedUrls: {},
    doGenerate: async () => {
      const first = step++ === 0;
      return {
        content: first
          ? [{ type: 'tool-call', toolCallId: 'call-1', toolName, input: JSON.stringify(input) }]
          : [{ type: 'text', text: 'Done' }],
        finishReason: first ? 'tool-calls' : 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
        response: { id: `id-${step}`, modelId: 'gpt-5.4-mini', timestamp: new Date(0) },
      } as any;
    },
    doStream: async () => {
      throw new Error('not used');
    },
  });
}

const lookup = createTool({
  id: 'lookup',
  description: 'Look up an item',
  strict: true,
  inputSchema: z.object({ id: z.string() }),
  execute: async () => ({ found: true }),
});

async function run(strict: boolean | undefined, inputSchema: z.ZodTypeAny, input: unknown) {
  const execute = vi.fn(async () => ({ ok: true }));
  const setFlags = createTool({
    id: 'set_flags',
    description: 'Set flags',
    inputSchema,
    ...(strict === undefined ? {} : { strict }),
    execute,
  });
  const agent = new Agent({
    name: 'flags',
    instructions: 'Set flags.',
    model: openAIModelCalling('set_flags', input),
    defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
    tools: { set_flags: setFlags, lookup },
  });
  const result = await agent.generate('Set color=red.', { maxSteps: 2 });
  return { execute, result };
}

describe('maps in a strict AI SDK v5 OpenAI request', () => {
  it.each([
    ['a tool that does not set strict', undefined],
    ['a strict: false tool', false],
  ])('passes a whole-input map to execute for %s', async (_, strict) => {
    const { execute } = await run(strict, z.record(z.string(), z.record(z.string(), z.number())), {
      entries: [{ key: 'size', value: [{ key: 'width', value: 2 }] }],
    });
    expect(execute).toHaveBeenCalledWith({ size: { width: 2 } }, expect.anything());
  });

  it.each([
    ['a tool that does not set strict', undefined],
    ['a strict: false tool', false],
  ])('passes a map field to execute for %s', async (_, strict) => {
    const { execute } = await run(strict, z.object({ tags: z.record(z.string(), z.string()) }), {
      tags: [{ key: 'color', value: 'red' }],
    });
    expect(execute).toHaveBeenCalledWith({ tags: { color: 'red' } }, expect.anything());
  });

  it('does not run the tool when a whole-input map names a key twice', async () => {
    const { execute } = await run(undefined, z.record(z.string(), z.string()), {
      entries: [
        { key: 'color', value: 'red' },
        { key: 'color', value: 'blue' },
      ],
    });
    expect(execute).not.toHaveBeenCalled();
  });
});
