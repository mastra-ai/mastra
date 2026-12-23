/**
 * Durable-agent observability integration tests.
 *
 * Unlike the unit test in @mastra/core (which mocks the span tracker, so its
 * wrapStream is identity and nothing nests/closes), these drive a REAL
 * Observability instance + the real ModelSpanTracker through a TestExporter and
 * assert the exported span tree: AGENT_RUN root, one MODEL_GENERATION, MODEL_STEP
 * / MODEL_INFERENCE / MODEL_CHUNK closing, TOOL_CALL nesting under its MODEL_STEP,
 * usage on the generation, and zero open spans — for both DurableAgent and
 * EventedAgent.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import {
  createDurableAgent,
  createEventedAgent,
  globalRunRegistry,
  rebuildRunToolsFromMastra,
} from '@mastra/core/agent/durable';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { SpanType, TracingEventType, getTimeToFirstChunkMs, resolveCurrentSpan } from '@mastra/core/observability';
import type { Processor, ProcessOutputStreamArgs } from '@mastra/core/processors';
import { InMemoryStore, MockStore } from '@mastra/core/storage';
import type { ChunkType } from '@mastra/core/stream';
import { createTool } from '@mastra/core/tools';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { waitForEndedSpans } from './ended-spans.test-utils';
import { TestExporter } from './exporters';

function textModel(text: string) {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: text },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/** The first `toolTurns` calls request a tool, the next returns final text — an agentic loop. */
function toolThenTextModel(toolName: string, toolArgs: object, finalText: string, toolTurns = 1) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const turn = call++;
      return {
        stream: convertArrayToReadableStream(
          turn < toolTurns
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: `call-${turn + 1}`,
                  toolName,
                  input: JSON.stringify(toolArgs),
                  providerExecuted: false,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: finalText },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 } },
              ],
        ),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

/**
 * Tool call then final text, where 900 of every 1000 input tokens come from the
 * prompt cache. Covers both deferred step closes: the tool-call step (closed
 * after the tools ran) and the final step (closed in the LLM step itself).
 */
function cachedToolThenTextModel() {
  const usage = { inputTokens: 1000, outputTokens: 10, totalTokens: 1010, cachedInputTokens: 900 };
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream(
        call++ === 0
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'call-1',
                toolName: 'get_weather',
                input: JSON.stringify({ city: 'Paris' }),
                providerExecuted: false,
              },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'It is 21C in Paris.' },
              { type: 'text-end', id: 'text-1' },
              { type: 'finish', finishReason: 'stop', usage },
            ],
      ),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/** An error the AI SDK retry ladder treats like a provider 5xx (`APICallError` markers + `isRetryable`). */
function retryableError(message: string): Error {
  const error = new Error(message) as Error & Record<symbol | string, unknown>;
  error[Symbol.for('vercel.ai.error')] = true;
  error[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
  error.isRetryable = true;
  error.statusCode = 503;
  return error;
}

/** The first call fails after `failAfterMs` without streaming anything; later calls stream `text`. */
function failOnceThenTextModel(text: string, failAfterMs: number) {
  const answer = textModel(text);
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async options => {
      if (call++ === 0) {
        await new Promise(resolve => setTimeout(resolve, failAfterMs));
        throw retryableError('provider unavailable');
      }
      return answer.doStream(options);
    },
  });
}

/** Fails after `failAfterMs` without streaming, under its own provider and model id. */
function failingAfterModel(provider: string, modelId: string, failAfterMs: number) {
  return new MockLanguageModelV2({
    provider,
    modelId,
    doStream: async () => {
      await new Promise(resolve => setTimeout(resolve, failAfterMs));
      throw new Error(`${modelId} is unavailable`);
    },
  });
}

/** Streams `text` at once, under its own provider and model id. */
function namedTextModel(provider: string, modelId: string, text: string) {
  const answer = textModel(text);
  return new MockLanguageModelV2({ provider, modelId, doStream: options => answer.doStream(options) });
}

/** Emits an error chunk so the run fails mid-stream (exercises the error path). */
function errorModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'error', error: new Error('mock model failure') },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/** Pass-through output processor that runs per-chunk via processOutputStream. */
class PassThroughStreamProcessor implements Processor {
  readonly id: string;
  readonly name: string;

  constructor(id: string) {
    this.id = id;
    this.name = `Stream: ${id}`;
  }

  async processOutputStream(args: ProcessOutputStreamArgs): Promise<ChunkType | null | undefined> {
    return args.part;
  }
}

/**
 * Same per-chunk processor, but declaring the span type it should be traced
 * as. The durable path builds this span in the `ProcessorState` constructor
 * rather than at a runner call site, so it is the one place a declaration
 * could be dropped while every other phase honours it.
 */
class DeclaringStreamProcessor implements Processor {
  readonly id = 'declaring-stream';
  readonly name = 'Declaring Stream';
  readonly spanType = SpanType.MEMORY_OPERATION;
  readonly spanName = 'memory: stream';
  readonly spanAttributes = { operationType: 'recall' } as const;

  async processOutputStream(args: ProcessOutputStreamArgs): Promise<ChunkType | null | undefined> {
    return args.part;
  }
}

/** Blocks the response at its first text delta, as a moderation processor would. */
class AbortOnTextProcessor implements Processor {
  readonly id = 'abort-on-text';
  readonly name = 'Abort on text';

  async processOutputStream({ part, abort }: ProcessOutputStreamArgs): Promise<ChunkType | null | undefined> {
    if (part.type === 'text-delta') abort('blocked');
    return part;
  }
}

const weatherTool = createTool({
  id: 'get_weather',
  description: 'Get the weather for a city',
  inputSchema: z.object({ city: z.string() }),
  outputSchema: z.object({ city: z.string(), tempC: z.number() }),
  execute: async ({ city }: { city: string }) => ({ city, tempC: 21 }),
});

function buildMastra(testExporter: TestExporter, agent: Agent, variant: 'durable' | 'evented' | 'plain') {
  const wrapped =
    variant === 'plain' ? agent : variant === 'durable' ? createDurableAgent({ agent }) : createEventedAgent({ agent });
  const mastra = new Mastra({
    agents: { wrapped } as any,
    storage: new MockStore(),
    observability: new Observability({
      configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
    }),
  });
  return { mastra, wrapped: mastra.getAgent('wrapped') as any };
}

/** Wait until span delivery to the exporter quiesces (count stable across two checks),
 *  rather than a fixed sleep. Neutral signal — doesn't pre-judge the assertions. */
async function settle(testExporter: TestExporter, maxMs = 2000) {
  let prev = -1;
  for (let waited = 0; waited < maxMs; waited += 20) {
    const n = testExporter.getAllSpans().length;
    if (n > 0 && n === prev) return;
    prev = n;
    await new Promise(r => setTimeout(r, 20));
  }
}

async function runToCompletion(wrapped: any, prompt: string, testExporter: TestExporter) {
  const res = await wrapped.stream(prompt);
  await res.output.consumeStream();
  await settle(testExporter);
  res.cleanup?.();
}

const idOf = (s: any) => s.id ?? s.spanId;
const parentOf = (s: any) => s.parentSpanId;
const clockOf = (s: any) =>
  s?.attributes?.completionStartTime ? +new Date(s.attributes.completionStartTime) : undefined;
const ttftAttributeOf = (s: any) => s?.attributes?.timeToFirstTokenMs;
const startOf = (s: any) => +new Date(s.startTime);
const byStart = (spans: any[]) => [...spans].sort((a, b) => +new Date(a.startTime) - +new Date(b.startTime));

describe('durable-agent observability — full span tree (real exporter)', () => {
  let testExporter: TestExporter;
  beforeEach(() => {
    testExporter = new TestExporter();
  });

  it('DurableAgent simple run: AGENT_RUN root → generation → step → inference → chunk, all closed', async () => {
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'x', model: textModel('Hello') as any });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'hi', testExporter);

    expect(testExporter.getTraceIds()).toHaveLength(1);
    const agentRuns = testExporter.getSpansByType('agent_run' as any);
    const generations = testExporter.getSpansByType('model_generation' as any);
    expect(agentRuns).toHaveLength(1);
    expect(generations).toHaveLength(1);
    // root is the agent_run, generation nests under it
    expect(testExporter.getRootSpans().map(idOf)).toContain(idOf(agentRuns[0]));
    expect(parentOf(generations[0])).toBe(idOf(agentRuns[0]));
    // step / inference / chunk exist and nest
    expect(testExporter.getSpansByType('model_step' as any).length).toBeGreaterThanOrEqual(1);
    expect(testExporter.getSpansByType('model_inference' as any).length).toBeGreaterThanOrEqual(1);
    // the whole point: nothing dangling
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('DurableAgent tool call: ONE generation, 2 steps, TOOL_CALL nested under a model_step, all closed', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
      tools: { get_weather: weatherTool },
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'weather in paris?', testExporter);

    expect(testExporter.getTraceIds()).toHaveLength(1);
    expect(testExporter.getSpansByType('agent_run' as any)).toHaveLength(1);
    const generations = testExporter.getSpansByType('model_generation' as any);
    expect(generations).toHaveLength(1); // Option A: one generation across the loop
    const steps = testExporter.getSpansByType('model_step' as any);
    expect(steps.length).toBeGreaterThanOrEqual(2); // tool-call step + final step
    const toolCalls = testExporter.getSpansByType('tool_call' as any);
    expect(toolCalls).toHaveLength(1);
    // TOOL_CALL nests under a MODEL_STEP (not agent_run / workflow)
    expect(steps.map(idOf)).toContain(parentOf(toolCalls[0]));
    // generation carries usage; nothing dangling
    expect((generations[0] as any).attributes?.usage).toBeDefined();
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('DurableAgent tool call: step, generation and AGENT_RUN carry the first inference clock', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
      tools: { get_weather: weatherTool },
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'weather in paris?', testExporter);

    // The final step ends the generation and AGENT_RUN from snapshots taken at
    // run start, so the clock must survive the loop state. The first step's only
    // provider chunk is a whole tool-call, which counts as the first chunk.
    const inferences = byStart(testExporter.getSpansByType('model_inference' as any));
    const steps = byStart(testExporter.getSpansByType('model_step' as any));
    expect(inferences).toHaveLength(2);
    const first = clockOf(inferences[0]);
    expect(first).toBeTypeOf('number');
    expect(clockOf(inferences[1])).toBeGreaterThan(first!);
    expect(steps.map(clockOf)).toEqual(inferences.map(clockOf));
    expect(clockOf(testExporter.getSpansByType('model_generation' as any)[0])).toBe(first);
    expect(clockOf(testExporter.getSpansByType('agent_run' as any)[0])).toBe(first);
    expect(steps.map(ttftAttributeOf)).toEqual(inferences.map(ttftAttributeOf));
    expect(inferences.map(ttftAttributeOf)).toEqual(inferences.map(s => s.timeToFirstTokenMs));

    // Later iterations rebuild the generation and AGENT_RUN from the run-start
    // snapshot; the second step's chunk must not overwrite the clocks mid-run,
    // so every exported update and end carries the first ones.
    for (const type of ['model_generation', 'agent_run']) {
      const span = testExporter.getSpansByType(type as any)[0] as any;
      expect(ttftAttributeOf(span)).toBe(inferences[0].timeToFirstTokenMs);
      expect(span.timeToFirstTokenMs).toBe(inferences[0].timeToFirstTokenMs);
      const { events } = testExporter.getBySpanId(idOf(span));
      for (const [read, expected] of [
        [clockOf, first],
        [ttftAttributeOf, inferences[0].timeToFirstTokenMs],
      ] as const) {
        const clocks = events.map(e => read((e as any).exportedSpan)).filter(c => c !== undefined);
        expect(clocks.length).toBeGreaterThan(0);
        expect(new Set(clocks)).toEqual(new Set([expected]));
      }
    }
  });

  it('DurableAgent suspend and resume twice: every segment carries its own clock', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.', 2) as any,
      tools: {
        get_weather: createTool({
          id: 'get_weather',
          description: 'Get the weather',
          inputSchema: z.object({ city: z.string() }),
          requireApproval: true,
          execute: async ({ city }) => ({ forecast: `Sunny in ${city}` }),
        }),
      },
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    const drainUntilApproval = async (out: { fullStream: AsyncIterable<{ type: string }> }) => {
      for await (const chunk of out.fullStream) {
        if (chunk.type === 'tool-call-approval') break;
      }
      await settle(testExporter);
    };
    const res = await wrapped.stream('weather in paris?');
    await drainUntilApproval(res);
    await drainUntilApproval(await wrapped.approveToolCall({ runId: res.runId }));
    await drainUntilApproval(await wrapped.approveToolCall({ runId: res.runId }));

    // Each suspension ends its spans as `suspended` and each resume opens fresh
    // ones with a later start, so every pair must carry its own first inference
    // clock, never one from before it started.
    const runs = byStart(testExporter.getSpansByType('agent_run' as any));
    const generations = byStart(testExporter.getSpansByType('model_generation' as any));
    const inferences = byStart(testExporter.getSpansByType('model_inference' as any));
    expect(runs).toHaveLength(3);
    expect(generations).toHaveLength(3);
    expect(inferences).toHaveLength(3);
    expect(runs.slice(1).every(run => (run as any).name.includes('(resumed)'))).toBe(true);
    const clocks = inferences.map(clockOf);
    clocks.forEach((clock, i) => {
      expect(clock).toBeGreaterThanOrEqual(+new Date((runs[i] as any).startTime));
      expect([clockOf(runs[i]), clockOf(generations[i])]).toEqual([clock, clock]);
      const ttft = (inferences[i] as any).timeToFirstTokenMs;
      expect(ttft).toBeTypeOf('number');
      expect([ttftAttributeOf(runs[i]), ttftAttributeOf(generations[i])]).toEqual([ttft, ttft]);
    });
    for (const span of [...runs, ...generations]) {
      const { events } = testExporter.getBySpanId(idOf(span));
      for (const read of [clockOf, ttftAttributeOf]) {
        const spanClocks = events.map(e => read((e as any).exportedSpan)).filter(c => c !== undefined);
        expect(new Set(spanClocks)).toEqual(new Set([read(span)]));
      }
    }
  });

  it('DurableAgent resume: the MODEL_STEP that suspended keeps only its suspension end', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
      tools: {
        get_weather: createTool({
          id: 'get_weather',
          description: 'Get the weather',
          inputSchema: z.object({ city: z.string() }),
          requireApproval: true,
          execute: async ({ city }) => ({ forecast: `Sunny in ${city}` }),
        }),
      },
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    const res = await wrapped.stream('weather in paris?');
    for await (const chunk of res.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }
    const resumed = await wrapped.approveToolCall({ runId: res.runId });
    for await (const _chunk of resumed.fullStream) {
      // Drain the resumed segment.
    }
    await settle(testExporter);

    // The suspension ended the step under the first generation; the resumed segment, whose
    // own generation is new, must not end it again when the approved tool completes.
    const [firstGeneration] = byStart(testExporter.getSpansByType(SpanType.MODEL_GENERATION));
    const endsOf = (spanId: string) =>
      testExporter
        .getBySpanId(spanId)
        .events.filter(event => event.type === TracingEventType.SPAN_ENDED)
        .map(event => event.exportedSpan.outcome);
    const steps = byStart(testExporter.getSpansByType(SpanType.MODEL_STEP));
    expect(steps).toHaveLength(2);
    expect(parentOf(steps[0])).toBe(idOf(firstGeneration));
    expect(endsOf(idOf(steps[0]))).toEqual(['suspend']);
    expect(endsOf(idOf(steps[1]))).toEqual(['success']);
  });

  it('DurableAgent simple run: generation and AGENT_RUN carry the inference clock', async () => {
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'x', model: textModel('Hello') as any });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'hi', testExporter);

    const inference = testExporter.getSpansByType('model_inference' as any)[0] as any;
    const first = clockOf(inference);
    expect(first).toBeTypeOf('number');
    for (const type of ['model_step', 'model_generation', 'agent_run']) {
      const span = testExporter.getSpansByType(type as any)[0] as any;
      expect(clockOf(span)).toBe(first);
      expect(ttftAttributeOf(span)).toBe(inference.timeToFirstTokenMs);
      expect(span.timeToFirstTokenMs).toBe(inference.timeToFirstTokenMs);
    }
    expect(inference.timeToFirstTokenMs).toBe(first! - startOf(inference));
  });

  it('DurableAgent retry: time to first token counts from the attempt that streamed, not the failed one', async () => {
    const failAfterMs = 200;
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: failOnceThenTextModel('Hello', failAfterMs) as any,
      maxRetries: 1,
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'hi', testExporter);

    const streamed = testExporter.getSpansByType('model_inference' as any).filter(span => clockOf(span) !== undefined);
    expect(streamed).toHaveLength(1);
    const inference = streamed[0] as any;
    for (const type of ['model_generation', 'agent_run']) {
      // The failed attempt ends its rebuilt generation too, so read the run's last end.
      const { events } = testExporter.getBySpanId(idOf(testExporter.getSpansByType(type as any)[0]));
      const ended = events.findLast(e => e.type === 'span_ended')!.exportedSpan as any;
      expect(ttftAttributeOf(ended)).toBe(inference.timeToFirstTokenMs);
      expect(ended.timeToFirstTokenMs).toBe(clockOf(inference)! - startOf(inference));
      expect(ended.timeToFirstTokenMs).toBeLessThan(failAfterMs);
      const values = events.map(e => ttftAttributeOf((e as any).exportedSpan)).filter(c => c !== undefined);
      expect(new Set(values)).toEqual(new Set([inference.timeToFirstTokenMs]));
    }
  });

  // Not at parity yet: the in-process Agent retries inside the AI SDK call (p-retry in
  // execute()), so one MODEL_INFERENCE covers the failed attempt and the backoff, and its
  // time to first token includes both. DurableAgent owns its retry loop and opens one
  // inference per attempt.
  it.fails('Agent retry: time to first token counts from the attempt that streamed, as on DurableAgent', async () => {
    const failAfterMs = 200;
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: failOnceThenTextModel('Hello', failAfterMs) as any,
      maxRetries: 1,
    });
    const { wrapped } = buildMastra(testExporter, agent, 'plain');
    await (await wrapped.stream('hi')).consumeStream();
    await settle(testExporter);

    const agentRun = testExporter.getSpansByType('agent_run' as any)[0] as any;
    expect(agentRun.timeToFirstTokenMs).toBeLessThan(failAfterMs);
  });

  it.each(['plain', 'durable'] as const)(
    '%s fallback: the model that streamed owns the time to first token and the inference label',
    async variant => {
      const failAfterMs = 200;
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'x',
        model: [
          { model: failingAfterModel('acme', 'acme-large', failAfterMs) as any, maxRetries: 0 },
          { model: namedTextModel('globex', 'globex-mini', 'Hello') as any, maxRetries: 0 },
        ],
      });
      const { wrapped } = buildMastra(testExporter, agent, variant);
      if (variant === 'plain') {
        await (await wrapped.stream('hi')).consumeStream();
        await settle(testExporter);
      } else {
        await runToCompletion(wrapped, 'hi', testExporter);
      }

      const inferences = byStart(testExporter.getSpansByType('model_inference' as any)) as any[];
      expect(inferences.map(span => span.attributes?.model)).toEqual(['acme-large', 'globex-mini']);
      const [failed, streamed] = inferences;
      expect(failed.errorInfo?.message).toBe('acme-large is unavailable');
      expect(clockOf(failed)).toBeUndefined();
      expect(failed.timeToFirstTokenMs).toBeUndefined();
      expect(streamed.timeToFirstTokenMs).toBeTypeOf('number');
      expect(streamed.timeToFirstTokenMs).toBeLessThan(failAfterMs);
      for (const type of ['model_generation', 'agent_run']) {
        const { events } = testExporter.getBySpanId(idOf(testExporter.getSpansByType(type as any)[0]));
        const ended = events.findLast(e => e.type === 'span_ended')!.exportedSpan as any;
        expect(ended.timeToFirstTokenMs).toBe(streamed.timeToFirstTokenMs);
      }
    },
  );

  it('Agent error-processor retry on one model: the attempt that streamed owns the value', async () => {
    const failAfterMs = 200;
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: [{ model: failOnceThenTextModel('Hello', failAfterMs) as any, maxRetries: 0 }],
      errorProcessors: [{ id: 'retry-once', name: 'Retry once', processAPIError: async () => ({ retry: true }) }],
    });
    const { wrapped } = buildMastra(testExporter, agent, 'plain');
    await (await wrapped.stream('hi')).consumeStream();
    await settle(testExporter);

    const inferences = byStart(testExporter.getSpansByType('model_inference' as any)) as any[];
    expect(inferences).toHaveLength(2);
    const [failed, streamed] = inferences;
    // The retry re-attempts the request within the same step, so the failed request ends with its error.
    expect(failed.errorInfo?.message).toBe('provider unavailable');
    expect(streamed.attributes?.finishReason).toBe('stop');
    expect(failed.timeToFirstTokenMs).toBeUndefined();
    expect(streamed.timeToFirstTokenMs).toBeLessThan(failAfterMs);
    const agentRun = testExporter.getSpansByType('agent_run' as any)[0] as any;
    expect(agentRun.timeToFirstTokenMs).toBe(streamed.timeToFirstTokenMs);
  });

  it('DurableAgent output processor abort: the ended generation and AGENT_RUN keep both timings', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: textModel('Hello') as any,
      outputProcessors: [new AbortOnTextProcessor()],
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'hi', testExporter);

    const spanOf = (type: string) => testExporter.getAllSpans().find(span => span.type === type) as any;
    const inferenceStart = startOf(spanOf('model_inference'));
    const first = clockOf(spanOf('model_step'));
    expect(first).toBeTypeOf('number');
    for (const type of ['model_generation', 'agent_run']) {
      const ended = testExporter.getSpansByType(type as any)[0] as any;
      expect(clockOf(ended)).toBe(first);
      expect(ttftAttributeOf(ended)).toBe(first! - inferenceStart);
      expect(ended.timeToFirstTokenMs).toBe(first! - inferenceStart);
      expect(getTimeToFirstChunkMs(ended)).toBe(first! - startOf(ended));
    }
  });

  it('DurableAgent fatal model error: root, generation, step AND inference all closed (no dangling)', async () => {
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'x', model: errorModel() as any });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    // the run fails; consuming the stream may reject — we only care that spans closed.
    try {
      await runToCompletion(wrapped, 'hi', testExporter);
    } catch {
      await new Promise(r => setTimeout(r, 50));
    }

    expect(testExporter.getSpansByType('agent_run' as any)).toHaveLength(1);
    // Regression guard for the durable-specific gap: MODEL_STEP + MODEL_INFERENCE
    // must close on error (reportGenerationError closes its open children).
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('DurableAgent output stream processors: PROCESSOR_RUN spans parent under AGENT_RUN, never orphan roots', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: textModel('Hello') as any,
      outputProcessors: [new PassThroughStreamProcessor('stream-a'), new PassThroughStreamProcessor('stream-b')],
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'hi', testExporter);

    // one trace, and the agent_run is the only span without a parentSpanId —
    // processor spans must not export as extra root rows (stores label the
    // trace by its latest parentless row)
    expect(testExporter.getTraceIds()).toHaveLength(1);
    const agentRuns = testExporter.getSpansByType('agent_run' as any);
    expect(agentRuns).toHaveLength(1);
    const parentless = testExporter.getAllSpans().filter((s: any) => !s.parentSpanId);
    expect(parentless.map(idOf)).toEqual([idOf(agentRuns[0])]);

    const processorSpans = testExporter
      .getAllSpans()
      .filter((s: any) => typeof s.name === 'string' && s.name.startsWith('output stream processor:'));
    expect(processorSpans.map((s: any) => s.name).sort()).toEqual([
      'output stream processor: stream-a',
      'output stream processor: stream-b',
    ]);
    for (const span of processorSpans) {
      expect(parentOf(span)).toBe(idOf(agentRuns[0]));
      expect((span as any).traceId).toBe((agentRuns[0] as any).traceId);
    }
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('DurableAgent output stream processors honour a declared span type', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: textModel('Hello') as any,
      outputProcessors: [new DeclaringStreamProcessor()],
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'hi', testExporter);

    const declared = testExporter.getAllSpans().filter((s: any) => s.name === 'memory: stream');
    expect(declared.length).toBeGreaterThan(0);
    for (const span of declared) {
      expect((span as any).type).toBe(SpanType.MEMORY_OPERATION);
      expect((span as any).attributes?.operationType).toBe('recall');
      expect((span as any).entityId).toBe('declaring-stream');
      // The executor's own pipeline facts still survive the retyping. These
      // spans come from the processor workflow, so the executor reads
      // 'workflow'; the legacy ProcessorState path is covered by a unit test
      // in @mastra/core, since no agent-level run reaches it.
      expect((span as any).attributes?.processorExecutor).toBe('workflow');
    }

    // The default label must be gone, not merely supplemented.
    const defaults = testExporter
      .getAllSpans()
      .filter((s: any) => typeof s.name === 'string' && s.name.startsWith('output stream processor:'));
    expect(defaults).toHaveLength(0);
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('DurableAgent tool call with output stream processors: every PROCESSOR_RUN span has a parent on the agent trace', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
      tools: { get_weather: weatherTool },
      outputProcessors: [new PassThroughStreamProcessor('stream-a')],
    });
    const { wrapped } = buildMastra(testExporter, agent, 'durable');
    await runToCompletion(wrapped, 'weather in paris?', testExporter);

    expect(testExporter.getTraceIds()).toHaveLength(1);
    const agentRuns = testExporter.getSpansByType('agent_run' as any);
    expect(agentRuns).toHaveLength(1);
    const parentless = testExporter.getAllSpans().filter((s: any) => !s.parentSpanId);
    expect(parentless.map(idOf)).toEqual([idOf(agentRuns[0])]);

    // the tool-call step runs the same processors through its own state map, so
    // more than one span per processor may exist — all must be parented on this trace
    const processorSpans = testExporter
      .getAllSpans()
      .filter((s: any) => typeof s.name === 'string' && s.name.startsWith('output stream processor:'));
    expect(processorSpans.length).toBeGreaterThanOrEqual(1);
    for (const span of processorSpans) {
      expect(parentOf(span)).toBe(idOf(agentRuns[0]));
      expect((span as any).traceId).toBe((agentRuns[0] as any).traceId);
    }
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('EventedAgent (fire-and-forget) closes the full tree at completion', async () => {
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
      tools: { get_weather: weatherTool },
    });
    const { wrapped } = buildMastra(testExporter, agent, 'evented');
    await runToCompletion(wrapped, 'weather in paris?', testExporter);

    expect(testExporter.getTraceIds()).toHaveLength(1);
    expect(testExporter.getSpansByType('agent_run' as any)).toHaveLength(1);
    expect(testExporter.getSpansByType('tool_call' as any)).toHaveLength(1);
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  // Deferred step closes used to copy the raw provider usage onto model_step, so
  // inputDetails.cacheRead was missing and cache dashboards showed 0% for these engines.
  it.each(['durable', 'evented'] as const)(
    '%s agent: every model_step reports prompt-cache reads the same way as the regular agent',
    async variant => {
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'use the tool',
        model: cachedToolThenTextModel() as any,
        tools: { get_weather: weatherTool },
      });
      const { wrapped } = buildMastra(testExporter, agent, variant);
      await runToCompletion(wrapped, 'weather in paris?', testExporter);

      const steps = byStart(testExporter.getSpansByType('model_step' as any));
      expect(steps).toHaveLength(2);
      for (const step of steps) {
        expect((step as any).attributes?.usage).toEqual({
          inputTokens: 1000,
          outputTokens: 10,
          inputDetails: { cacheRead: 900, text: 100 },
          outputDetails: { text: 10 },
        });
      }
    },
  );

  // Issue #29818: MODEL_INFERENCE ended at the raw provider `finish` without output, so
  // exporters that send it as the model call (OTel/Langfuse, Datadog, PostHog) showed a
  // prompt with no response. It must carry the processed response, while its timing
  // still stops at the provider finish and excludes the tool that runs afterwards.
  it.each(['plain', 'durable', 'evented'] as const)(
    '%s agent: each model call span carries its processed response, timed without the tool',
    async variant => {
      class RedactProcessor implements Processor {
        readonly id = 'redact';
        readonly name = 'Redact';
        async processOutputStream({ part }: ProcessOutputStreamArgs): Promise<ChunkType | null | undefined> {
          if (part.type === 'text-delta') {
            return { ...part, payload: { ...part.payload, text: part.payload.text.replace('42', '[REDACTED]') } };
          }
          return part;
        }
      }
      const slowLookup = createTool({
        id: 'lookup',
        description: 'Look something up',
        inputSchema: z.object({ q: z.string() }),
        execute: async () => {
          await new Promise(r => setTimeout(r, 50));
          return { value: 42 };
        },
      });
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'x',
        model: toolThenTextModel('lookup', { q: 'answer' }, 'The answer is 42.') as any,
        tools: { lookup: slowLookup },
        outputProcessors: [new RedactProcessor()],
      });
      const { wrapped } = buildMastra(testExporter, agent, variant);
      if (variant === 'plain') {
        await (await wrapped.stream('What is the answer?')).consumeStream();
        await settle(testExporter);
      } else {
        await runToCompletion(wrapped, 'What is the answer?', testExporter);
      }

      const inferences = byStart(testExporter.getSpansByType('model_inference' as any)) as any[];
      expect(inferences).toHaveLength(2);
      expect(inferences[0].output).toMatchObject({
        text: '',
        toolCalls: [{ toolCallId: 'call-1', toolName: 'lookup', args: { q: 'answer' } }],
      });
      expect(inferences[1].output).toMatchObject({ text: 'The answer is [REDACTED].', toolCalls: [] });
      expect(JSON.stringify(inferences.map(i => i.output))).not.toContain('42');
      expect(inferences[0].attributes).toMatchObject({ finishReason: 'tool-calls', usage: { inputTokens: 10 } });

      const [toolCall] = testExporter.getSpansByType('tool_call' as any) as any[];
      expect(+new Date(inferences[0].endTime)).toBeLessThanOrEqual(startOf(toolCall));
      expect(testExporter.getIncompleteSpans()).toHaveLength(0);
    },
  );

  // Issue #29779: core 1.82 records the model call from the raw provider stream, whose
  // `finish` chunk carries no model id. The serving model arrives earlier in
  // `response-metadata`, so the inference span must keep it instead of falling back to
  // the requested model (wrong under gateway failover, and lost in PostHog generations).
  it.each(['plain', 'durable', 'evented'] as const)(
    '%s agent: each model call span reports the model that actually served the request',
    async variant => {
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'x',
        model: namedTextModel('test-provider', 'requested-model', 'Hello') as any,
      });
      const { wrapped } = buildMastra(testExporter, agent, variant);
      if (variant === 'plain') {
        await (await wrapped.stream('hi')).consumeStream();
        await settle(testExporter);
      } else {
        await runToCompletion(wrapped, 'hi', testExporter);
      }

      const [inference] = byStart(testExporter.getSpansByType('model_inference' as any)) as any[];
      expect(inference.attributes).toMatchObject({ model: 'requested-model', responseModel: 'mock-model-id' });
    },
  );

  // A processor that drops `step-finish` must not leave the model call span open:
  // MODEL_INFERENCE waits for the processed step-finish, so the run's finish settles it.
  it.each(['plain', 'durable', 'evented'] as const)(
    '%s agent: every model call span ends when an output processor drops step-finish',
    async variant => {
      class DropStepFinishProcessor implements Processor {
        readonly id = 'drop-step-finish';
        readonly name = 'Drop step-finish';
        async processOutputStream({ part }: ProcessOutputStreamArgs): Promise<ChunkType | null | undefined> {
          return part.type === 'step-finish' ? null : part;
        }
      }
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'use the tool',
        model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
        tools: { get_weather: weatherTool },
        outputProcessors: [new DropStepFinishProcessor()],
      });
      const { wrapped } = buildMastra(testExporter, agent, variant);
      if (variant === 'plain') {
        await (await wrapped.stream('weather in paris?')).consumeStream();
        await settle(testExporter);
      } else {
        await runToCompletion(wrapped, 'weather in paris?', testExporter);
      }

      const inferences = testExporter.getSpansByType('model_inference' as any) as any[];
      expect(inferences).toHaveLength(2);
      for (const inference of inferences) {
        expect(inference.endTime).toBeDefined();
        expect(inference.attributes?.usage).toBeDefined();
      }
      const openInferences = testExporter.getIncompleteSpans().filter((s: any) => s.span?.type === 'model_inference');
      expect(openInferences).toHaveLength(0);
    },
  );
});

/** Calls `get_weather` `calls` times in one step until the prompt holds the results, then answers. */
function parallelWeatherModel(calls: number) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const answered = prompt.some(message => message.role === 'tool');
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
          ...(answered
            ? [
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'Sunny everywhere.' },
                { type: 'text-end', id: 'text-1' },
              ]
            : Array.from({ length: calls }, (_, i) => ({
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: `call-${i + 1}`,
                toolName: 'get_weather',
                input: JSON.stringify({ city: `City ${i + 1}` }),
                providerExecuted: false,
              }))),
          {
            type: 'finish',
            finishReason: answered ? 'stop' : 'tool-calls',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          },
        ] as any),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

/**
 * The input a span was exported with before it ended. Exporters that only handle the end (OTel,
 * Langfuse, PostHog, ClickHouse, DuckDB) take the input from the end, so the end must carry the same.
 */
function inputBeforeEnd(exporter: TestExporter, spanId: string) {
  return exporter
    .getBySpanId(spanId)
    .events.find(event => event.type !== TracingEventType.SPAN_ENDED && event.exportedSpan.input !== undefined)
    ?.exportedSpan.input;
}

/**
 * Every MODEL_STEP ends with the prompt it sent, every TOOL_CALL nests under the MODEL_STEP that
 * made it, and nothing is left open.
 */
function expectToolStepTraced(exporter: TestExporter, toolCalls: number) {
  const steps = byStart(exporter.getSpansByType(SpanType.MODEL_STEP)) as any[];
  expect(steps).toHaveLength(2);
  for (const step of steps) {
    expect(step.input).toBeDefined();
    expect(step.input).toEqual(inputBeforeEnd(exporter, idOf(step)));
  }
  const calls = exporter.getSpansByType(SpanType.TOOL_CALL);
  expect(calls).toHaveLength(toolCalls);
  expect(calls.map(parentOf)).toEqual(calls.map(() => idOf(steps[0])));
  expect(exporter.getIncompleteSpans()).toEqual([]);
}

// The tool step looks up the MODEL_STEP span it nests under, and ends on suspension: the copy its
// process kept when it ran the model step, or the model step's stored result on any other worker.
describe('durable-agent observability: tool calls under their model step (real exporter)', () => {
  let testExporter: TestExporter;
  const hosts: Mastra[] = [];
  beforeEach(() => {
    testExporter = new TestExporter();
  });
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map(host => host.shutdown()));
  });

  function weatherAgent(calls: number) {
    return new Agent({
      id: 'a',
      name: 'a',
      instructions: 'use the tool',
      model: parallelWeatherModel(calls) as any,
      tools: { get_weather: weatherTool },
    });
  }

  it.each([
    ['durable', 1],
    ['evented', 1],
    ['durable', 3],
    ['evented', 3],
  ] as const)('%s agent, %i tool calls in one step, in one process', async (variant, calls) => {
    const { wrapped } = buildMastra(testExporter, weatherAgent(calls), variant);
    await runToCompletion(wrapped, 'weather?', testExporter);

    expectToolStepTraced(testExporter, calls);
  });

  // `api` starts the run and runs no steps; the workers take step events in turn, so some tool
  // steps run on a worker that did not run the model step that called them.
  it.each([1, 2] as const)(
    'evented agent on storage v%i, tool calls on a worker that did not run the model step',
    async storageVersion => {
      const storage = new InMemoryStore();
      const pubsub = new SerializingPubSub();
      const cache = new InMemoryServerCache();
      const model = parallelWeatherModel(3);
      const modelSteps: string[] = [];
      const toolSteps: string[] = [];
      const instance = async (host: string) => {
        const agent = new Agent({
          id: 'weather',
          name: 'weather',
          instructions: 'use the tool',
          model: model as any,
          inputProcessors: [{ id: 'records-model-step', processInputStep: () => void modelSteps.push(host) }],
          tools: {
            get_weather: createTool({
              id: 'get_weather',
              description: 'Get the weather for a city',
              inputSchema: z.object({ city: z.string() }),
              execute: async ({ city }) => {
                toolSteps.push(host);
                return { city, tempC: 21 };
              },
            }),
          },
          durable: { executionEngine: 'evented', storageVersion },
        });
        const mastra = new Mastra({
          agents: { weather: agent },
          storage,
          pubsub,
          cache,
          logger: false,
          observability: new Observability({
            configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
          }),
          ...(host === 'api' ? { workers: false as const } : {}),
        });
        hosts.push(mastra);
        if (host !== 'api') await mastra.startWorkers();
        return mastra;
      };
      const api = await instance('api');
      await instance('w1');
      await instance('w2');

      const output = await api.getAgent('weather').stream('weather?', { maxSteps: 3 });
      expect(await output.text).toBe('Sunny everywhere.');
      await settle(testExporter);

      expect(modelSteps).toHaveLength(2);
      expect(toolSteps).toHaveLength(3);
      expect(toolSteps.filter(host => host !== modelSteps[0]).length).toBeGreaterThan(0);
      expectToolStepTraced(testExporter, 3);
    },
  );

  it.each(['durable', 'evented'] as const)(
    '%s agent: the MODEL_STEP that asks for approval ends with its input, and the resume closes the rest',
    async variant => {
      const agent = new Agent({
        id: 'a',
        name: 'a',
        instructions: 'use the tool',
        model: toolThenTextModel('get_weather', { city: 'Paris' }, 'It is 21C in Paris.') as any,
        tools: {
          get_weather: createTool({
            id: 'get_weather',
            description: 'Get the weather',
            inputSchema: z.object({ city: z.string() }),
            requireApproval: true,
            execute: async ({ city }) => ({ forecast: `Sunny in ${city}` }),
          }),
        },
      });
      const { wrapped } = buildMastra(testExporter, agent, variant);
      const res = await wrapped.stream('weather in paris?');
      for await (const chunk of res.fullStream) {
        if (chunk.type === 'tool-call-approval') break;
      }
      await settle(testExporter);
      const [suspended] = testExporter.getSpansByType(SpanType.MODEL_STEP) as any[];
      expect(suspended.endTime).toBeDefined();
      expect(suspended.input).toBeDefined();
      expect(suspended.input).toEqual(inputBeforeEnd(testExporter, idOf(suspended)));

      const resumed = await wrapped.approveToolCall({ runId: res.runId });
      for await (const _chunk of resumed.fullStream) {
        // Drain the resumed segment.
      }
      await settle(testExporter);

      const ends = testExporter
        .getBySpanId(idOf(suspended))
        .events.filter(event => event.type === TracingEventType.SPAN_ENDED)
        .map(event => event.exportedSpan.outcome);
      expect(ends).toEqual(['suspend']);
      // A resumed execution did not open the step that suspended, so its tool call nests under its own generation.
      const generations = byStart(testExporter.getSpansByType(SpanType.MODEL_GENERATION));
      const calls = testExporter.getSpansByType(SpanType.TOOL_CALL);
      expect(calls.map(parentOf)).toEqual([idOf(generations[1])]);
      expect(testExporter.getIncompleteSpans()).toEqual([]);
    },
  );

  // A foreach over the tool calls sends every call on each call's event, so a copy of the model
  // step's span, whose input is the whole prompt, on each call was published once per pair of calls.
  it('evented agent on storage v2: tool calls and their results do not carry the model step span on the bus', async () => {
    const pubsub = new RecordingPubSub();
    const agent = new Agent({
      id: 'weather',
      name: 'weather',
      instructions: 'use the tool',
      model: parallelWeatherModel(3) as any,
      tools: { get_weather: weatherTool },
      durable: { executionEngine: 'evented', storageVersion: 2 },
    });
    const mastra = new Mastra({
      agents: { weather: agent },
      storage: new InMemoryStore(),
      pubsub,
      logger: false,
      observability: new Observability({
        configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
      }),
    });
    hosts.push(mastra);
    await mastra.startWorkers();

    const output = await mastra.getAgent('weather').stream('weather?', { maxSteps: 3 });
    expect(await output.text).toBe('Sunny everywhere.');
    await settle(testExporter);

    const copies = { onToolCalls: 0, elsewhere: 0 };
    const walk = (value: unknown) => {
      if (value === null || typeof value !== 'object') return;
      if (!Array.isArray(value) && 'stepSpanData' in value) {
        if ('toolCallId' in value) copies.onToolCalls++;
        else copies.elsewhere++;
      }
      for (const child of Object.values(value)) walk(child);
    };
    for (const event of pubsub.workflowEvents) walk(JSON.parse(event));
    expect(copies.elsewhere).toBeGreaterThan(0);
    expect(copies.onToolCalls).toBe(0);
    expectToolStepTraced(testExporter, 3);
  });
});

// A worker new to a run rebuilds the run's tools, memory, workspace and processors before the step can
// run. That rebuild has its own span under the run's agent span; a warm step opens none. Redis Streams
// reports that it delivers across processes, which takes the event processor's broker path, so both
// answers are covered.
describe.each([false, true])(
  'durable-agent observability: cold runtime rebuild on a worker new to the run (real exporter, deliversAcrossProcesses: %s)',
  acrossProcesses => {
    const SLOW_MODEL_MS = 50;
    const newBus = () => (acrossProcesses ? new CrossProcessPubSub() : new SerializingPubSub());
    let testExporter: TestExporter;
    const hosts: Mastra[] = [];
    beforeEach(() => {
      testExporter = new TestExporter();
    });
    afterEach(async () => {
      await Promise.all(hosts.splice(0).map(host => host.shutdown()));
    });

    /** `api` starts the run and runs no steps, so every step runs on `w1` or `w2`. */
    async function coldWorkers(config: (host: string) => Omit<ConstructorParameters<typeof Agent>[0], 'id' | 'name'>) {
      const storage = new InMemoryStore();
      const pubsub = newBus();
      const cache = new InMemoryServerCache();
      const instance = async (host: string) => {
        const agent = new Agent({
          id: 'weather',
          name: 'weather',
          ...config(host),
          durable: { executionEngine: 'evented' },
        });
        const mastra = new Mastra({
          agents: { weather: agent },
          storage,
          pubsub,
          cache,
          logger: false,
          observability: new Observability({
            configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
          }),
          ...(host === 'api' ? { workers: false as const } : {}),
        });
        hosts.push(mastra);
        if (host !== 'api') await mastra.startWorkers();
        return mastra;
      };
      const api = await instance('api');
      await instance('w1');
      await instance('w2');
      return api;
    }

    const restoreSpans = () =>
      testExporter.getSpansByType(SpanType.GENERIC).filter(span => span.name === 'agent:restore-runtime') as any[];
    /**
     * Whether a workspace resolver call is the rebuild's own direct lookup, not one made during tool
     * assembly or by a processor. The rebuild calls `getWorkspace` itself, and the resolver runs in the
     * same synchronous call, so the frame right after `Agent.getWorkspace` is in `resolve-runtime`.
     * Looking for `convertTools` anywhere in the stack missed lookups that tool assembly makes after an
     * await, whose stack no longer shows it.
     */
    /**
     * Records a resolver call in the request context. A cold rebuild reuses a lookup made on an unchanged
     * context, so a case about the rebuild's own lookup makes every lookup change the context.
     */
    const recordLookup = (requestContext: {
      get: (key: string) => unknown;
      set: (key: string, value: unknown) => void;
    }) => requestContext.set('lookups', ((requestContext.get('lookups') as number | undefined) ?? 0) + 1);
    const isRebuildWorkspaceLookup = () => {
      const frames = new Error().stack?.split('\n') ?? [];
      const getter = frames.findIndex(frame => frame.includes('Agent.getWorkspace'));
      return getter >= 0 && /resolve-runtime\.ts/.test(frames[getter + 1] ?? '');
    };
    /**
     * Waits until `rebuilds` restore spans and `agentRuns` agent spans have their end events, and no span
     * the exporter has seen start is still without one. Failure metadata and phases arrive only with the
     * end event, and each Mastra instance exports through its own observability instance, so a worker's
     * rebuild span can arrive after the agent span the API instance ends.
     */
    const waitForRunEnded = (rebuilds: number, agentRuns = 1) =>
      waitForEndedSpans(
        testExporter,
        () => restoreSpans().length >= rebuilds && testExporter.getSpansByType(SpanType.AGENT_RUN).length >= agentRuns,
        `${rebuilds} ended restore span(s) and ${agentRuns} ended agent span(s)`,
      );

    it('evented agent: each cold step records its rebuild under the agent span, a warm step none', async () => {
      const model = toolThenTextModel('get_weather', { city: 'Paris' }, 'Sunny.', 2);
      const rebuildsOn: string[] = [];
      const modelSteps: string[] = [];
      // Spans made from the current context stand for the calls a resolver makes, such as
      // `@mastra/connect`'s Platform calls, which parent on the ambient span. The rebuild's own direct
      // lookups (called from `resolve-runtime`) must each see the restore span as their current span.
      const directLookups: Array<{ name: string; current?: string }> = [];
      const callSpan = (name: string) => {
        const current = resolveCurrentSpan();
        if (/resolve-runtime\.ts:\d+/.test(new Error().stack ?? ''))
          directLookups.push({ name, current: current?.name });
        current?.createChildSpan({ type: SpanType.GENERIC, name }).end();
      };
      const memories = new Map(['api', 'w1', 'w2'].map(host => [host, new MockMemory()]));
      const api = await coldWorkers(host => ({
        instructions: 'use the tool',
        inputProcessors: [{ id: 'records-model-step', processInputStep: () => void modelSteps.push(host) }],
        // Each tool assembly calls this once.
        tools: () => {
          if (host !== 'api') {
            rebuildsOn.push(host);
            callSpan('platform-call');
          }
          return { get_weather: weatherTool };
        },
        // Each lookup records itself in the request context, so the rebuild's memo never reuses the tool
        // build's lookups and the rebuild's own lookups are made.
        workspace: ({ requestContext }) => {
          recordLookup(requestContext);
          if (host !== 'api') callSpan('platform-call:workspace');
          return undefined;
        },
        memory: ({ requestContext }) => {
          recordLookup(requestContext);
          if (host !== 'api') callSpan('platform-call:memory');
          return memories.get(host)!;
        },
        // A slow model lookup, so its time must show in its own phase. Only the rebuild resolves the model
        // directly; tool assembly and the processors do not.
        model: async () => {
          if (host !== 'api') await new Promise(resolve => setTimeout(resolve, SLOW_MODEL_MS));
          return model as any;
        },
      }));

      const output = await api.getAgent('weather').stream('weather?', { maxSteps: 5 });
      expect(await output.text).toBe('Sunny.');
      // Each rebuild's tool assembly is counted as it runs, before its span ends.
      await waitForRunEnded(rebuildsOn.length);

      const [agentRun] = testExporter.getSpansByType(SpanType.AGENT_RUN) as any[];
      const restores = restoreSpans();
      expect(modelSteps.filter(host => host !== 'api')).toHaveLength(3);
      // One span per rebuild, counted apart from the spans. Three model steps on two workers put two
      // on one worker, and the second of those is warm, so fewer model steps rebuilt than ran.
      expect(restores).toHaveLength(rebuildsOn.length);
      expect(restores.filter(span => span.attributes?.caller === 'model-step').length).toBeLessThan(3);
      // The workers take step events in turn, so a tool step runs on the worker that did not run its model step.
      expect(restores.some(span => span.attributes?.caller === 'tool-step')).toBe(true);

      const all = testExporter.getAllSpans() as any[];
      const childrenOf = (span: any) => all.filter(child => parentOf(child) === idOf(span)).map(child => child.name);
      for (const restore of restores) {
        expect(restore.traceId).toBe(agentRun.traceId);
        expect(parentOf(restore)).toBe(idOf(agentRun));
        expect(restore.endTime).toBeDefined();
        expect(restore.errorInfo).toBeUndefined();
        // A worker new to the run holds only the placeholder entry; a tool step there lacks the tool itself.
        expect(restore.metadata.runId).toBe(output.runId);
        expect(restore.attributes.reason).toBe(
          restore.attributes.caller === 'tool-step' ? 'tool-missing' : 'placeholder',
        );
        expect(restore.metadata.swallowed).toBeUndefined();
        // Each turn makes one call, so no step joined another's rebuild.
        expect(restore.metadata.joinedSteps).toBeUndefined();
        // What describes the rebuild is not copied to the spans under it; the run id is.
        for (const child of all.filter(span => parentOf(span) === idOf(restore))) {
          expect(child.metadata?.runId).toBe(output.runId);
          expect(child.metadata?.caller).toBeUndefined();
          expect(child.metadata?.reason).toBeUndefined();
          expect(child.attributes?.caller).toBeUndefined();
        }
        expect(childrenOf(restore)).toEqual(
          expect.arrayContaining([
            'agent:prepare-tools',
            'platform-call',
            'platform-call:workspace',
            'platform-call:memory',
          ]),
        );
        // Phase times are real durations that fit inside the span.
        const phasesMs: Record<string, number> = restore.metadata.phasesMs;
        for (const ms of Object.values(phasesMs)) expect(ms).toBeGreaterThanOrEqual(0);
        const total = Object.values(phasesMs).reduce((sum, ms) => sum + ms, 0);
        expect(total).toBeLessThanOrEqual(+new Date(restore.endTime) - +new Date(restore.startTime) + 5);
      }
      // The rebuild's direct workspace and memory lookups ran with the restore span current.
      expect(directLookups.map(lookup => lookup.name)).toEqual(
        expect.arrayContaining(['platform-call:workspace', 'platform-call:memory']),
      );
      expect(new Set(directLookups.map(lookup => lookup.current))).toEqual(new Set(['agent:restore-runtime']));
      const modelStepRestore = restores.find(span => span.attributes?.caller === 'model-step');
      expect(modelStepRestore.attributes.stepIndex).toEqual(expect.any(Number));
      // The slow model lookup shows in its own phase.
      expect(modelStepRestore.metadata.phasesMs.model).toBeGreaterThanOrEqual(SLOW_MODEL_MS - 2);
      expect(Object.keys(modelStepRestore.metadata.phasesMs)).toEqual(
        expect.arrayContaining([
          'agent',
          'toolsets',
          'tools',
          'model',
          'modelList',
          'memory',
          'workspace',
          'inputProcessors',
          'outputProcessors',
          'errorProcessors',
          'llmRequestProcessors',
        ]),
      );
      // The tool step rebuilds tools, memory, workspace and the processors to run the call with, but no model.
      const toolStepRestore = restores.find(span => span.attributes?.caller === 'tool-step');
      expect(toolStepRestore.attributes).toMatchObject({
        toolCallId: expect.stringMatching(/^call-/),
        rehydrateProcessors: true,
        reason: 'tool-missing',
      });
      expect(Object.keys(toolStepRestore.metadata.phasesMs).sort()).toEqual(
        [
          'agent',
          'toolsets',
          'tools',
          'memory',
          'workspace',
          'inputProcessors',
          'outputProcessors',
          'errorProcessors',
          'llmRequestProcessors',
        ].sort(),
      );
      // The rebuilt agent span is only a parent: the run's own end is its only end.
      const agentEnds = testExporter
        .getBySpanId(idOf(agentRun))
        .events.filter(event => event.type === TracingEventType.SPAN_ENDED);
      expect(agentEnds).toHaveLength(1);
      expect(testExporter.getIncompleteSpans()).toEqual([]);
    });

    // The workspace lookup after the tool build fails on the workers. Without output processors the
    // step goes on without a workspace; with them it fails, since it would publish unprocessed output.
    it.each([
      { hasProcessor: false, swallowed: true },
      { hasProcessor: true, swallowed: false },
    ])(
      'evented agent: a failed rebuild ends its span with the error (swallowed: $swallowed)',
      async ({ hasProcessor, swallowed }) => {
        let failedLookups = 0;
        const api = await coldWorkers(host => ({
          instructions: 'answer',
          // A fixed id, so the worker finds its own instance of the model after the rebuild failed.
          model: [{ id: 'primary', model: textModel('Hello.') as any }],
          workspace: ({ requestContext }) => {
            // Each lookup records itself in the request context, so the rebuild's memo never reuses the
            // tool build's lookup and the rebuild's own lookup is made.
            recordLookup(requestContext);
            // The tool build's own lookup succeeds, so the failure lands on the rebuild's `workspace` phase.
            if (host !== 'api' && isRebuildWorkspaceLookup()) {
              failedLookups++;
              throw new Error('workspace unreachable');
            }
            return undefined;
          },
          ...(hasProcessor ? { outputProcessors: [new PassThroughStreamProcessor('pass')] } : {}),
        }));
        // Registering the agents looks the workspace up too; only the run's lookups count.
        failedLookups = 0;

        const output = await api.getAgent('weather').stream('hi', { maxSteps: 1 });
        const text = await output.text.catch(() => undefined);
        // The model step's rebuild, and after a recovered failure the finish step's.
        await waitForRunEnded(swallowed ? 2 : 1);

        // The model step rebuilds; after a recovered failure the finish step rebuilds again for what it lacks.
        const callers = restoreSpans().map(span => span.attributes?.caller);
        expect(callers.sort()).toEqual(swallowed ? ['finalize', 'model-step'] : ['model-step']);
        const restore = restoreSpans().find(span => span.attributes?.caller === 'model-step');
        const [agentRun] = testExporter.getSpansByType(SpanType.AGENT_RUN) as any[];
        expect(restore.traceId).toBe(agentRun.traceId);
        expect(parentOf(restore)).toBe(idOf(agentRun));
        expect(restore.attributes.reason).toBe('placeholder');
        // Each rebuild runs its failing lookup once, however the span's context is entered.
        expect(failedLookups).toBe(restoreSpans().filter(span => span.metadata.failedPhase === 'workspace').length);
        expect(
          (testExporter.getAllSpans() as any[]).some(
            span => span.name === 'agent:prepare-tools' && parentOf(span) === idOf(restore),
          ),
        ).toBe(true);
        expect(restore.endTime).toBeDefined();
        expect(restore.metadata.failedPhase).toBe('workspace');
        expect(restore.metadata.phasesMs).toEqual(expect.objectContaining({ agent: expect.any(Number) }));
        if (swallowed) {
          // The run went on, so the span is not an error: it says what failed.
          expect(restore.errorInfo).toBeUndefined();
          expect(restore.metadata.swallowed).toBe(true);
          expect(restore.metadata.error).toEqual({ name: 'Error', message: 'workspace unreachable' });
          expect(text).toBe('Hello.');
        } else {
          expect(restore.errorInfo?.message).toBe('workspace unreachable');
          expect(restore.metadata.swallowed).toBeUndefined();
          expect(text).not.toBe('Hello.');
        }
        expect(testExporter.getIncompleteSpans()).toEqual([]);
      },
    );

    // The tool step's own rebuild, called as the tool step calls it, under a real agent span.
    it.each([
      { label: 'recovered: the agent is not registered on this worker', registered: false, swallowed: true },
      { label: 'thrown: the processors cannot be rebuilt', registered: true, swallowed: false },
    ])('tool-step rebuild failure is recorded on its span ($label)', async ({ registered, swallowed }) => {
      let failedLookups = 0;
      const mastra = new Mastra({
        agents: registered
          ? {
              weather: new Agent({
                id: 'weather',
                name: 'weather',
                instructions: 'answer',
                model: textModel('Hello.') as any,
                tools: { get_weather: weatherTool },
                workspace: ({ requestContext }) => {
                  // As above: recorded, so the memo does not reuse the tool build's lookup.
                  recordLookup(requestContext);
                  if (isRebuildWorkspaceLookup()) {
                    failedLookups++;
                    throw new Error('workspace unreachable');
                  }
                  return undefined;
                },
              }),
            }
          : {},
        logger: false,
        observability: new Observability({
          configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
        }),
      });
      hosts.push(mastra);
      // Registering the agent looks the workspace up too; only the rebuild's lookups count.
      failedLookups = 0;
      const agentRun = mastra.observability.getDefaultInstance()!.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent run',
        attributes: {},
      });

      const rebuild = rebuildRunToolsFromMastra({
        mastra,
        runId: 'tool-step-failure',
        agentId: 'weather',
        state: { threadId: undefined, resourceId: undefined } as any,
        options: {} as any,
        rehydrateProcessors: true,
        restoreTrace: { caller: 'tool-step', toolCallId: 'call-1', reason: 'tool-missing', parent: () => agentRun },
      });
      if (swallowed) await expect(rebuild).resolves.toBeUndefined();
      else await expect(rebuild).rejects.toThrow('Failed to rebuild processor pipeline');
      agentRun.end();
      await waitForRunEnded(1);

      const [restore] = restoreSpans();
      expect(restoreSpans()).toHaveLength(1);
      expect(parentOf(restore)).toBe(agentRun.id);
      expect(restore.traceId).toBe(agentRun.traceId);
      expect(restore.attributes).toMatchObject({ caller: 'tool-step', toolCallId: 'call-1', reason: 'tool-missing' });
      expect(restore.endTime).toBeDefined();
      // The failing lookup ran once.
      expect(failedLookups).toBe(registered ? 1 : 0);
      if (swallowed) {
        expect(restore.errorInfo).toBeUndefined();
        expect(restore.metadata).toMatchObject({ swallowed: true, failedPhase: 'agent' });
        expect(restore.metadata.error.name).toBe('DurableAgentNotFoundError');
      } else {
        expect(restore.errorInfo?.message).toBe('workspace unreachable');
        expect(restore.metadata.swallowed).toBeUndefined();
        expect(restore.metadata.failedPhase).toBe('workspace');
      }
      globalRunRegistry.delete('tool-step-failure');
    });

    // A tool the rebuild built, run without a tracing context of its own, falls back to the context it
    // was built with. That must not be the restore span, which has ended by then and may serve several
    // steps once rebuilds are shared.
    it('tools a rebuild builds do not keep the restore span as their tracing context', async () => {
      const mastra = new Mastra({
        agents: {
          weather: new Agent({
            id: 'weather',
            name: 'weather',
            instructions: 'answer',
            model: textModel('Hello.') as any,
            tools: { get_weather: weatherTool },
          }),
        },
        logger: false,
        observability: new Observability({
          configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
        }),
      });
      hosts.push(mastra);
      const agentRun = mastra.observability.getDefaultInstance()!.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent run',
        attributes: {},
      });

      const rebuilt = await rebuildRunToolsFromMastra({
        mastra,
        runId: 'tool-fallback-context',
        agentId: 'weather',
        state: { threadId: undefined, resourceId: undefined } as any,
        options: {} as any,
        rehydrateProcessors: true,
        restoreTrace: { caller: 'tool-step', parent: () => agentRun },
      });
      await (rebuilt!.tools.get_weather as any).execute({ city: 'Paris' }, { toolCallId: 'call-1', messages: [] });
      agentRun.end();
      await waitForEndedSpans(
        testExporter,
        () =>
          testExporter.getSpansByType(SpanType.AGENT_RUN).length === 1 &&
          testExporter.getSpansByType(SpanType.TOOL_CALL).length === 1,
        'the ended agent span and tool call',
      );

      const [restore] = restoreSpans();
      const [toolCall] = testExporter.getSpansByType(SpanType.TOOL_CALL) as any[];
      expect(restore).toBeDefined();
      expect(toolCall).toBeDefined();
      expect(parentOf(toolCall)).toBeUndefined();
      expect(toolCall.traceId).not.toBe(agentRun.traceId);
      globalRunRegistry.delete('tool-fallback-context');
    });

    // A resumed run carries a new segment. The worker that holds the run rebuilds its tools for the
    // segment's caller (COR-1660), and records that rebuild too.
    it('evented agent: a resume on the worker that holds the run records the segment rebuild', async () => {
      const storage = new InMemoryStore();
      const bus = newBus();
      const cache = new InMemoryServerCache();
      const instance = async (host: string) => {
        const agent = new Agent({
          id: 'weather',
          name: 'weather',
          instructions: 'use the tool',
          model: toolThenTextModel('get_weather', { city: 'Paris' }, 'Sunny.') as any,
          tools: {
            get_weather: createTool({
              id: 'get_weather',
              description: 'Get the weather',
              inputSchema: z.object({ city: z.string() }),
              requireApproval: true,
              execute: async ({ city }) => ({ forecast: `Sunny in ${city}` }),
            }),
          },
          durable: { executionEngine: 'evented' },
        });
        const mastra = new Mastra({
          agents: { weather: agent },
          storage,
          pubsub: bus,
          cache,
          logger: false,
          observability: new Observability({
            configs: { test: { serviceName: 'durable-tracing-it', exporters: [testExporter] } },
          }),
          ...(host === 'api' ? { workers: false as const } : {}),
        });
        hosts.push(mastra);
        if (host !== 'api') await mastra.startWorkers();
        return mastra;
      };
      const api = await instance('api');
      await instance('w1');

      const agent = api.getAgent('weather');
      const first = await agent.stream('weather in paris?');
      for await (const chunk of first.fullStream) {
        if (chunk.type === 'tool-call-approval') break;
      }
      const resumed = await agent.approveToolCall({ runId: first.runId });
      expect(await resumed.text).toBe('Sunny.');
      // The worker exports through its own observability instance, so its spans can arrive after the
      // agent spans: wait for the segment rebuild itself and both agent spans.
      await waitForEndedSpans(
        testExporter,
        () =>
          restoreSpans().some(span => span.attributes?.reason === 'segment-changed') &&
          testExporter.getSpansByType(SpanType.AGENT_RUN).length >= 2,
        'an ended segment rebuild span and both ended agent spans',
      );

      const segment = restoreSpans().filter(span => span.attributes?.reason === 'segment-changed');
      expect(segment.length).toBeGreaterThan(0);
      // The resume opened its own agent span; the segment's rebuild belongs under it, not the first one.
      const agentRuns = byStart(testExporter.getSpansByType(SpanType.AGENT_RUN) as any[]);
      expect(agentRuns).toHaveLength(2);
      for (const span of segment) {
        expect(parentOf(span)).toBe(idOf(agentRuns[1]));
        expect(Object.keys(span.metadata.phasesMs).sort()).toEqual(['agent', 'tools', 'toolsets']);
      }
      expect(testExporter.getIncompleteSpans()).toEqual([]);
    });

    // An unsampled run exports nothing, the rebuild included.
    it('evented agent: an unsampled run records no rebuild span', async () => {
      let rebuilds = 0;
      const storage = new InMemoryStore();
      const bus = newBus();
      const cache = new InMemoryServerCache();
      const instance = async (host: string) => {
        const mastra = new Mastra({
          agents: {
            weather: new Agent({
              id: 'weather',
              name: 'weather',
              instructions: 'use the tool',
              model: toolThenTextModel('get_weather', { city: 'Paris' }, 'Sunny.') as any,
              // Each tool assembly calls this once, so it counts the rebuilds on the worker.
              tools: () => {
                if (host !== 'api') rebuilds++;
                return { get_weather: weatherTool };
              },
              durable: { executionEngine: 'evented' },
            }),
          },
          storage,
          pubsub: bus,
          cache,
          logger: false,
          observability: new Observability({
            configs: {
              test: {
                serviceName: 'durable-tracing-it',
                exporters: [testExporter],
                sampling: { type: 'never' as any },
              },
            },
          }),
          ...(host === 'api' ? { workers: false as const } : {}),
        });
        hosts.push(mastra);
        if (host !== 'api') await mastra.startWorkers();
        return mastra;
      };
      const api = await instance('api');
      await instance('w1');

      const output = await api.getAgent('weather').stream('weather?', { maxSteps: 3 });
      expect(await output.text).toBe('Sunny.');
      await settle(testExporter, 500);
      // The worker did rebuild the run; nothing of it was exported.
      expect(rebuilds).toBeGreaterThan(0);
      expect(testExporter.getAllSpans()).toEqual([]);
    });
  },
);

/** A real broker sends events as JSON; `EventEmitterPubSub` alone would share objects between instances. */
class SerializingPubSub extends EventEmitterPubSub {
  async publish(...[topic, event, options]: Parameters<EventEmitterPubSub['publish']>) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)), options);
  }
}

/** Reports cross-process delivery, as Redis Streams does. */
class CrossProcessPubSub extends SerializingPubSub {
  override get deliversAcrossProcesses(): boolean {
    return true;
  }
}

/** Serializes like a broker and keeps every `workflows` event as it was sent. */
class RecordingPubSub extends EventEmitterPubSub {
  workflowEvents: string[] = [];
  async publish(...[topic, event, options]: Parameters<EventEmitterPubSub['publish']>) {
    const json = JSON.stringify(event);
    if (topic === 'workflows') this.workflowEvents.push(json);
    return super.publish(topic, JSON.parse(json), options);
  }
}
