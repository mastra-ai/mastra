import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { createEventedAgent } from '../durable/create-evented-agent';
import { globalRunRegistry } from '../durable/run-registry';

/**
 * Story: OpenAI strict mode cannot express a map, so a tool whose whole input is a map is sent as
 * `{ entries: [{ key, value }] }` and its calls are rebuilt into the map. When the model names a key twice, the call
 * cannot be rebuilt. For a map whose values can be anything, the `{ entries }` call itself is a valid map, so without
 * an explicit error the tool would run with a key called "entries". The tool must not ask for approval or run; the
 * model must get an error it can act on, and the call must stay as the model sent it.
 */
const repeated = {
  entries: [
    { key: 'color', value: 'red' },
    { key: 'color', value: 'blue' },
  ],
};
const fixed = { entries: [{ key: 'color', value: 'red' }] };
const REPEATED_MESSAGE = 'The key "color" appears more than once in this map.';

type Step = { toolName: string; input: unknown } | 'text';

/** An OpenAI Responses model that makes one call per step, then answers. Records every prompt it is sent. */
function scriptedOpenAIModel(steps: Step[], prompts: unknown[] = []) {
  let step = 0;
  const partsFor = (current: Step, n: number): any[] =>
    current === 'text'
      ? [
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'Done' },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]
      : [
          {
            type: 'tool-call',
            toolCallId: `call-${n}`,
            toolName: current.toolName,
            input: JSON.stringify(current.input),
            providerMetadata: { openai: { itemId: `fc_${n}` } },
          },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ];
  const next = (prompt: unknown) => {
    prompts.push(prompt);
    const n = ++step;
    return partsFor(steps[Math.min(n, steps.length) - 1]!, n);
  };
  return new MockLanguageModelV2({
    provider: 'openai.responses',
    modelId: 'gpt-5.4-mini',
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `r${step + 1}`, modelId: 'gpt-5.4-mini', timestamp: new Date(0) },
        ...next(prompt),
      ]),
    }),
    doGenerate: async ({ prompt }) => {
      const parts = next(prompt);
      const finish = parts.find(part => part.type === 'finish');
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        content: parts
          .filter(part => part.type === 'tool-call' || part.type === 'text-delta')
          .map(part => (part.type === 'text-delta' ? { type: 'text', text: part.delta } : part)),
        finishReason: finish.finishReason,
        usage: finish.usage,
        response: { id: `r${step}`, modelId: 'gpt-5.4-mini', timestamp: new Date(0) },
      } as any;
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

function setFlagsTool(execute: (input: unknown) => unknown, extra: Record<string, unknown> = {}) {
  return createTool({
    id: 'set_flags',
    description: 'Set flags',
    inputSchema: z.record(z.string(), z.any()),
    execute: async input => execute(input),
    ...extra,
  });
}

/** The tool result and the call arguments the model was shown for `toolCallId` on a later step. */
function seenByModel(prompts: unknown[], toolCallId: string) {
  const parts = (prompts as any[]).flat().flatMap((m: any) => (Array.isArray(m?.content) ? m.content : []));
  const result = parts.find((p: any) => p?.type === 'tool-result' && p.toolCallId === toolCallId);
  const call = parts.find((p: any) => p?.type === 'tool-call' && p.toolCallId === toolCallId);
  // The error message as the model reads it, not JSON-escaped.
  const message = result?.output?.value?.message;
  return { result: typeof message === 'string' ? message : JSON.stringify(result?.output), args: call?.input };
}

describe('a repeated key in a map sent as entries', () => {
  it.each(['generate', 'stream'] as const)(
    'rejects ambiguous map/list arguments before %s execution and runs the corrected retry',
    async method => {
      const prompts: unknown[] = [];
      const execute = vi.fn((input: unknown) => ({ ok: input }));
      const inputSchema = z.object({
        tags: z.union([z.record(z.string(), z.number()), z.array(z.object({ key: z.string(), value: z.string() }))]),
      });
      const agent = new Agent({
        name: 'flags',
        instructions: 'Set flags.',
        model: scriptedOpenAIModel(
          [
            { toolName: 'set_flags', input: { tags: [] } },
            { toolName: 'set_flags', input: { tags: [{ key: 'n', value: 1 }] } },
            'text',
          ],
          prompts,
        ),
        defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
        tools: { set_flags: setFlagsTool(execute, { inputSchema }), lookup },
      });
      if (method === 'generate') await agent.generate('Set n.', { maxSteps: 3 });
      else await (await agent.stream('Set n.', { maxSteps: 3 })).consumeStream();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith({ tags: { n: 1 } });
      expect(seenByModel(prompts, 'call-1').result).toMatch(/ambiguous/i);
    },
  );

  it.each(['generate', 'stream'] as const)(
    'stops the call before execute with %s, keeps the call as sent, and runs the corrected retry',
    async method => {
      const prompts: unknown[] = [];
      const execute = vi.fn((input: unknown) => ({ ok: input }));
      const agent = new Agent({
        name: 'flags',
        instructions: 'Set flags.',
        model: scriptedOpenAIModel(
          [{ toolName: 'set_flags', input: repeated }, { toolName: 'set_flags', input: fixed }, 'text'],
          prompts,
        ),
        defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
        tools: { set_flags: setFlagsTool(execute), lookup },
      });

      if (method === 'generate') {
        await agent.generate('Set color.', { maxSteps: 3 });
      } else {
        // Agent.stream starts eligible tools eagerly by default.
        await (await agent.stream('Set color.', { maxSteps: 3 })).consumeStream();
      }

      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith({ color: 'red' });
      const first = seenByModel(prompts, 'call-1');
      expect(first.result).toContain(REPEATED_MESSAGE);
      expect(first.args).toEqual(repeated);
    },
  );

  it('stops the call when eager tool execution is off', async () => {
    const prompts: unknown[] = [];
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const agent = new Agent({
      name: 'flags',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel([{ toolName: 'set_flags', input: repeated }, 'text'], prompts),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute), lookup },
    });
    await (await agent.stream('Set color.', { maxSteps: 2, eagerToolExecution: false })).consumeStream();
    expect(execute).not.toHaveBeenCalled();
    expect(seenByModel(prompts, 'call-1').result).toContain(REPEATED_MESSAGE);
  });

  it('stops the call before asking for approval', async () => {
    const prompts: unknown[] = [];
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const agent = new Agent({
      name: 'flags',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel([{ toolName: 'set_flags', input: repeated }, 'text'], prompts),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute, { requireApproval: true }), lookup },
    });
    const stream = await agent.stream('Set color.', { maxSteps: 2 });
    const types: string[] = [];
    for await (const chunk of stream.fullStream) types.push(chunk.type);

    expect(types).not.toContain('tool-call-approval');
    expect(execute).not.toHaveBeenCalled();
    expect(seenByModel(prompts, 'call-1').result).toContain(REPEATED_MESSAGE);
  });

  it('stops a call whose entry is not { key, value }', async () => {
    const prompts: unknown[] = [];
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const agent = new Agent({
      name: 'flags',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel([{ toolName: 'set_flags', input: { entries: [{ key: 'color' }] } }, 'text'], prompts),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute), lookup },
    });
    await agent.generate('Set color.', { maxSteps: 2 });
    expect(execute).not.toHaveBeenCalled();
    expect(seenByModel(prompts, 'call-1').result).toContain('Each entry in this map must be an object with a string');
  });

  it('shows at most 100 characters of a long repeated key', async () => {
    const prompts: unknown[] = [];
    const execute = vi.fn();
    const key = 'k'.repeat(500);
    const agent = new Agent({
      name: 'flags',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel(
        [
          {
            toolName: 'set_flags',
            input: {
              entries: [
                { key, value: 1 },
                { key, value: 2 },
              ],
            },
          },
          'text',
        ],
        prompts,
      ),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute), lookup },
    });
    await agent.generate('Set flags.', { maxSteps: 2 });
    const { result } = seenByModel(prompts, 'call-1');
    expect(execute).not.toHaveBeenCalled();
    expect(result).toContain(`The key "${'k'.repeat(100)}…" appears more than once in this map.`);
    expect(result).not.toContain('k'.repeat(101));
  });

  it('runs a map with a real key named entries, sent in a request that is not strict', async () => {
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const agent = new Agent({
      name: 'flags',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel([{ toolName: 'set_flags', input: repeated }, 'text']),
      tools: { set_flags: setFlagsTool(execute) },
    });
    await agent.generate('Set color.', { maxSteps: 2 });
    expect(execute).toHaveBeenCalledWith(repeated);
  });

  it('runs a map whose single key is named entries in a strict request', async () => {
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const agent = new Agent({
      name: 'flags',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel([
        { toolName: 'set_flags', input: { entries: [{ key: 'entries', value: [1] }] } },
        'text',
      ]),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute), lookup },
    });
    await agent.generate('Set entries.', { maxSteps: 2 });
    expect(execute).toHaveBeenCalledWith({ entries: [1] });
  });
});

describe('a repeated key in a map sent as entries, in durable agents', () => {
  let pubsub: EventEmitterPubSub;
  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
  });
  afterEach(async () => {
    globalRunRegistry.clear();
    await pubsub.close();
  });

  it.each([
    ['durable', createDurableAgent],
    ['evented', createEventedAgent],
  ] as const)('stops the call before execute in a %s agent and runs the corrected retry', async (kind, create) => {
    const prompts: unknown[] = [];
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const baseAgent = new Agent({
      id: `${kind}-flags`,
      name: `${kind}-flags`,
      instructions: 'Set flags.',
      model: scriptedOpenAIModel(
        [{ toolName: 'set_flags', input: repeated }, { toolName: 'set_flags', input: fixed }, 'text'],
        prompts,
      ),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute), lookup },
    });
    const agent = create({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { [`${kind}Flags`]: agent } });

    const result = await agent.stream('Set color.', { maxSteps: 3 });
    await result.output.consumeStream();
    result.cleanup();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ color: 'red' });
    const first = seenByModel(prompts, 'call-1');
    expect(first.result).toContain(REPEATED_MESSAGE);
    expect(first.args).toEqual(repeated);
  });

  it.each([
    ['durable', createDurableAgent],
    ['evented', createEventedAgent],
  ] as const)('stops the call before asking for approval in a %s agent', async (kind, create) => {
    const prompts: unknown[] = [];
    const execute = vi.fn((input: unknown) => ({ ok: input }));
    const baseAgent = new Agent({
      id: `${kind}-approval-flags`,
      name: `${kind}-approval-flags`,
      instructions: 'Set flags.',
      model: scriptedOpenAIModel([{ toolName: 'set_flags', input: repeated }, 'text'], prompts),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlagsTool(execute, { requireApproval: true }), lookup },
    });
    const agent = create({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage: new MockStore(), agents: { [`${kind}ApprovalFlags`]: agent } });

    const onSuspended = vi.fn();
    const result = await agent.stream('Set color.', { maxSteps: 2, onSuspended });
    await result.output.consumeStream();
    result.cleanup();

    expect(onSuspended).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(seenByModel(prompts, 'call-1').result).toContain(REPEATED_MESSAGE);
  });
});
