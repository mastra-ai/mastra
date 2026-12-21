import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory';
import { MockStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { globalRunRegistry } from '../durable/run-registry';

/**
 * Story: a background-enabled tool gets a framework-injected `_background` field. When its whole input is a map, a
 * strict AI SDK v5 OpenAI request cannot express a map beside fixed keys, so the
 * request failed. The tool is now sent as `{ _background, entries }`: the map travels as entries, `_background` stays
 * a separate control field, and both are read back so background routing works as it does without strict mode.
 */
type Step = { toolName: string; input: unknown } | 'text';

function scriptedOpenAIModel(steps: Step[], prompts: unknown[], tools: unknown[]) {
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
          },
          { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ];
  return new MockLanguageModelV2({
    provider: 'openai.responses',
    modelId: 'gpt-5.4-mini',
    doStream: async ({ prompt, tools: sentTools }) => {
      prompts.push(prompt);
      tools.push(sentTools);
      const n = ++step;
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r${n}`, modelId: 'gpt-5.4-mini', timestamp: new Date(0) },
          ...partsFor(steps[Math.min(n, steps.length) - 1]!, n),
        ]),
      };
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

function toolResultFor(prompts: unknown[], toolCallId: string) {
  const parts = (prompts as any[]).flat().flatMap((m: any) => (Array.isArray(m?.content) ? m.content : []));
  const results = parts.filter((p: any) => p?.type === 'tool-result' && p.toolCallId === toolCallId);
  const output = results.at(-1)?.output;
  const message = output?.value?.message;
  return typeof message === 'string' ? message : JSON.stringify(output);
}

describe('a background tool whose whole input is a map, in a strict AI SDK v5 OpenAI request', () => {
  const storage = new MockStore();
  let mastra: Mastra;
  let thread = 0;

  beforeEach(() => {
    mastra = new Mastra({ logger: false, storage, backgroundTasks: { enabled: true } });
  });
  afterEach(async () => {
    await mastra.backgroundTaskManager?.shutdown();
    const bgStore = await storage.getStore('backgroundTasks');
    await bgStore?.dangerouslyClearAll();
  });

  async function run(steps: Step[], { strictRequest = true } = {}) {
    const prompts: unknown[] = [];
    const tools: unknown[] = [];
    const execute = vi.fn(async (input: unknown) => ({ ok: input }));
    const setFlags = createTool({
      id: 'set_flags',
      description: 'Set flags',
      inputSchema: z.record(z.string(), z.any()),
      background: { enabled: true },
      execute: async input => execute(input),
    });
    const agent = new Agent({
      id: 'bg-map',
      name: 'bg-map',
      instructions: 'Set flags.',
      model: scriptedOpenAIModel(steps, prompts, tools),
      defaultOptions: strictRequest ? { providerOptions: { openai: { strictJsonSchema: true } } } : {},
      tools: strictRequest ? { set_flags: setFlags, lookup } : { set_flags: setFlags },
      memory: new MockMemory(),
    });
    mastra.addAgent(agent, 'bg-map');
    const chunks: any[] = [];
    const result = await agent.stream('Set flags.', {
      memory: { thread: `bg-map-${++thread}`, resource: 'user-1' },
      maxSteps: steps.length,
    });
    for await (const chunk of result.fullStream) chunks.push(chunk);
    const sent = (tools[0] as any[])?.find((tool: any) => tool.name === 'set_flags')?.inputSchema;
    return { prompts, chunks, execute, sent };
  }

  const started = (chunks: any[]) => chunks.filter(chunk => chunk.type === 'background-task-started');

  it('sends the map as entries beside a separate _background field, and runs the tool in the background', async () => {
    const { chunks, execute, sent } = await run([
      { toolName: 'set_flags', input: { _background: null, entries: [{ key: 'color', value: 'red' }] } },
      'text',
    ]);

    expect(chunks.find(chunk => chunk.type === 'error')).toBeUndefined();
    expect(sent).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(sent.properties).sort()).toEqual(['_background', 'entries']);
    expect([...sent.required].sort()).toEqual(['_background', 'entries']);
    expect(JSON.stringify(sent)).not.toContain('propertyNames');
    expect(started(chunks)).toHaveLength(1);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith({ color: 'red' }));
  });

  it('reads the _background field back, so a foreground override runs the tool inline', async () => {
    const { chunks, execute } = await run([
      {
        toolName: 'set_flags',
        input: {
          _background: { enabled: null, disposition: 'foreground', timeoutMs: null, maxRetries: null },
          entries: [{ key: 'color', value: 'red' }],
        },
      },
      'text',
    ]);

    expect(started(chunks)).toHaveLength(0);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ color: 'red' });
  });

  it('keeps a map key named entries as data', async () => {
    const { execute } = await run([
      { toolName: 'set_flags', input: { _background: null, entries: [{ key: 'entries', value: 'x' }] } },
      'text',
    ]);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith({ entries: 'x' }));
  });

  it('rejects a map entry named _background before scheduling, since that name is the control field', async () => {
    const { prompts, chunks, execute } = await run([
      { toolName: 'set_flags', input: { _background: null, entries: [{ key: '_background', value: 'x' }] } },
      'text',
    ]);
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(started(chunks)).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(toolResultFor(prompts, 'call-1')).toContain('The key "_background" is reserved');
  });

  it('rejects a repeated key before scheduling', async () => {
    const { prompts, chunks, execute } = await run([
      {
        toolName: 'set_flags',
        input: {
          _background: null,
          entries: [
            { key: 'color', value: 'red' },
            { key: 'color', value: 'blue' },
          ],
        },
      },
      'text',
    ]);
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(started(chunks)).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(toolResultFor(prompts, 'call-1')).toContain('The key "color" appears more than once in this map.');
  });

  it('sends the map as written when the request is not strict', async () => {
    const { execute, sent } = await run([{ toolName: 'set_flags', input: { color: 'red' } }, 'text'], {
      strictRequest: false,
    });
    expect(sent.properties).toHaveProperty('_background');
    expect(sent.properties).not.toHaveProperty('entries');
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith({ color: 'red' }));
  });
});

describe('a background tool whose whole input is a map, in a durable agent', () => {
  const storage = new MockStore();
  let pubsub: EventEmitterPubSub;
  let mastra: Mastra;

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
    mastra = new Mastra({ logger: false, storage, backgroundTasks: { enabled: true } });
  });
  afterEach(async () => {
    await mastra.backgroundTaskManager?.shutdown();
    globalRunRegistry.clear();
    await pubsub.close();
    const bgStore = await storage.getStore('backgroundTasks');
    await bgStore?.dangerouslyClearAll();
  });

  async function runDurable(id: string, steps: Step[]) {
    const prompts: unknown[] = [];
    const execute = vi.fn(async (input: unknown) => ({ ok: input }));
    const setFlags = createTool({
      id: 'set_flags',
      description: 'Set flags',
      inputSchema: z.record(z.string(), z.any()),
      background: { enabled: true },
      execute: async input => execute(input),
    });
    const baseAgent = new Agent({
      id,
      name: id,
      instructions: 'Set flags.',
      model: scriptedOpenAIModel(steps, prompts, []),
      defaultOptions: { providerOptions: { openai: { strictJsonSchema: true } } },
      tools: { set_flags: setFlags, lookup },
    });
    const agent = createDurableAgent({ agent: baseAgent, pubsub });
    new Mastra({ logger: false, storage, backgroundTasks: { enabled: true }, agents: { [id]: agent as any } });
    const chunks: any[] = [];
    const { cleanup } = await agent.stream('Set flags.', {
      maxSteps: steps.length,
      onChunk: chunk => chunks.push(chunk),
    });
    return { prompts, chunks, execute, cleanup };
  }

  it('schedules the call and runs the tool with the map', async () => {
    const { chunks, execute, cleanup } = await runDurable('durable-bg-map', [
      { toolName: 'set_flags', input: { _background: null, entries: [{ key: 'color', value: 'red' }] } },
      'text',
    ]);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith({ color: 'red' }), { timeout: 10_000 });
    expect(chunks.filter(chunk => chunk.type === 'background-task-started')).toHaveLength(1);
    cleanup();
  });

  it('rejects a repeated key before scheduling', async () => {
    const { prompts, chunks, execute, cleanup } = await runDurable('durable-bg-map-repeated', [
      {
        toolName: 'set_flags',
        input: {
          _background: null,
          entries: [
            { key: 'color', value: 'red' },
            { key: 'color', value: 'blue' },
          ],
        },
      },
      'text',
    ]);
    await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(1), { timeout: 10_000 });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(chunks.filter(chunk => chunk.type === 'background-task-started')).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
    expect(toolResultFor(prompts, 'call-1')).toContain('The key "color" appears more than once in this map.');
    cleanup();
  });
});
