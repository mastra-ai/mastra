/**
 * Provider-tool observability integration tests.
 *
 * Drives a real Observability instance + ModelSpanTracker through a TestExporter
 * and asserts where PROVIDER_TOOL_CALL spans land in the exported tree:
 * - a result that resolves in the calling step nests under that MODEL_STEP,
 * - a result that resolves in a later step nests under the step that delivered it,
 *   with the start time backdated to the call,
 * - a call whose result never arrives falls back to the AGENT_RUN anchor,
 * for both the regular and durable agent loops.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { AgentConfig } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import type { OutputProcessor } from '@mastra/core/processors';
import { MockStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { TestExporter } from './exporters';

const testUsage = { inputTokens: 10, outputTokens: 20, totalTokens: 30 };

/** Provider tool-call and tool-result resolve within a single model step. */
function sameStepProviderToolModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'resp-1', modelId: 'mock-model', timestamp: new Date(0) },
        {
          type: 'tool-call',
          toolCallId: 'srvtoolu_1',
          toolName: 'web_search',
          input: '{"query":"AI news"}',
          providerExecuted: true,
        },
        {
          type: 'tool-result',
          toolCallId: 'srvtoolu_1',
          toolName: 'web_search',
          result: { answer: 'search results' },
          providerExecuted: true,
        },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'done' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: testUsage },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

/**
 * Step 1: provider tool-call (no result) + client tool-call forcing a second step.
 * Step 2: the provider tool-result arrives, then final text.
 */
function crossStepProviderToolModel() {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const first = call++ === 0;
      return {
        stream: convertArrayToReadableStream(
          first
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'resp-1', modelId: 'mock-model', timestamp: new Date(0) },
                {
                  type: 'tool-call',
                  toolCallId: 'srvtoolu_2',
                  toolName: 'web_search',
                  input: '{"query":"deferred"}',
                  providerExecuted: true,
                },
                {
                  type: 'tool-call',
                  toolCallId: 'call-client-1',
                  toolName: 'get_weather',
                  input: '{"city":"Paris"}',
                  providerExecuted: false,
                },
                { type: 'finish', finishReason: 'tool-calls', usage: testUsage },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'resp-2', modelId: 'mock-model', timestamp: new Date(0) },
                {
                  type: 'tool-result',
                  toolCallId: 'srvtoolu_2',
                  toolName: 'web_search',
                  result: { answer: 'late results' },
                  providerExecuted: true,
                },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'done' },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage: testUsage },
              ],
        ),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

/**
 * Step 1: reasoning, a provider tool-call with its result, and a client tool-call.
 * The result carries no `providerExecuted` flag, as with AI SDK v3+ providers.
 * With `flagged: false` the call carries none either, as with gateway tools.
 * Step 2: final text.
 */
function reasoningProviderToolModel({ flagged = true } = {}) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const first = call++ === 0;
      return {
        stream: convertArrayToReadableStream(
          first
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'resp-1', modelId: 'mock-model', timestamp: new Date(0) },
                { type: 'reasoning-start', id: 'reasoning-1' },
                { type: 'reasoning-delta', id: 'reasoning-1', delta: 'Search first.' },
                { type: 'reasoning-end', id: 'reasoning-1' },
                {
                  type: 'tool-call',
                  toolCallId: 'srvtoolu_4',
                  toolName: 'web_search',
                  input: '{"query":"Paris weather"}',
                  ...(flagged && { providerExecuted: true }),
                },
                {
                  type: 'tool-result',
                  toolCallId: 'srvtoolu_4',
                  toolName: 'web_search',
                  result: { answer: 'partial' },
                  preliminary: true,
                },
                {
                  type: 'tool-result',
                  toolCallId: 'srvtoolu_4',
                  toolName: 'web_search',
                  result: { answer: 'Sunny' },
                },
                {
                  type: 'tool-call',
                  toolCallId: 'call-client-1',
                  toolName: 'get_weather',
                  input: '{"city":"Paris"}',
                },
                { type: 'finish', finishReason: 'tool-calls', usage: testUsage },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'resp-2', modelId: 'mock-model', timestamp: new Date(0) },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'done' },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage: testUsage },
              ],
        ),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

/** Provider tool-call whose result never arrives before the run finishes. */
function abandonedProviderToolModel() {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'resp-1', modelId: 'mock-model', timestamp: new Date(0) },
        {
          type: 'tool-call',
          toolCallId: 'srvtoolu_3',
          toolName: 'web_search',
          input: '{"query":"lost"}',
          providerExecuted: true,
        },
        { type: 'text-start', id: 'text-1' },
        { type: 'text-delta', id: 'text-1', delta: 'done' },
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: testUsage },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
}

const weatherTool = createTool({
  id: 'get_weather',
  description: 'Get the weather for a city',
  inputSchema: z.object({ city: z.string() }),
  outputSchema: z.object({ city: z.string(), tempC: z.number() }),
  execute: async ({ city }: { city: string }) => ({ city, tempC: 21 }),
});

type AgentOverrides = Partial<Pick<AgentConfig, 'tools' | 'inputProcessors' | 'outputProcessors'>>;

function buildAgent(model: MockLanguageModelV2, overrides?: AgentOverrides) {
  const testExporter = new TestExporter();
  const agent = new Agent({
    id: 'provider-tool-agent',
    name: 'provider-tool-agent',
    instructions: 'test',
    model,
    tools: { get_weather: weatherTool },
    ...overrides,
  });
  const mastra = new Mastra({
    agents: { agent },
    observability: new Observability({
      configs: { test: { serviceName: 'provider-tool-tracing-it', exporters: [testExporter] } },
    }),
  });
  return { agent: mastra.getAgent('agent'), testExporter };
}

function buildDurableAgent(model: MockLanguageModelV2, overrides?: AgentOverrides) {
  const testExporter = new TestExporter();
  const agent = new Agent({
    id: 'provider-tool-agent',
    name: 'provider-tool-agent',
    instructions: 'test',
    model,
    tools: { get_weather: weatherTool },
    ...overrides,
  });
  const wrapped = createDurableAgent({ agent });
  const mastra = new Mastra({
    agents: { wrapped } as any,
    storage: new MockStore(),
    observability: new Observability({
      configs: { test: { serviceName: 'provider-tool-tracing-it', exporters: [testExporter] } },
    }),
  });
  return { agent: mastra.getAgent('wrapped') as any, testExporter };
}

/** Wait until span delivery to the exporter quiesces (count stable across several checks). */
async function settle(testExporter: TestExporter, maxMs = 2000) {
  let prev = -1;
  let stable = 0;
  for (let waited = 0; waited < maxMs; waited += 20) {
    const n = testExporter.getAllSpans().length;
    if (n > 0 && n === prev) {
      stable++;
      if (stable >= 3) return;
    } else {
      stable = 0;
    }
    prev = n;
    await new Promise(r => setTimeout(r, 20));
  }
}

async function runToCompletion(agent: any, testExporter: TestExporter, abortSignal?: AbortSignal) {
  const res = await agent.stream('Search for AI news', { abortSignal });
  for await (const _ of res.fullStream) {
    // drain
  }
  await settle(testExporter);
}

describe('PROVIDER_TOOL_CALL span placement', () => {
  it('nests under the MODEL_STEP when the result resolves in the calling step', async () => {
    const { agent, testExporter } = buildAgent(sameStepProviderToolModel());
    await runToCompletion(agent, testExporter);

    const [providerSpan] = testExporter.getSpansByType('provider_tool_call' as any);
    expect(providerSpan).toBeDefined();
    const [stepSpan] = testExporter.getSpansByType('model_step' as any);
    expect(providerSpan.parentSpanId).toBe(stepSpan.id);
    expect(providerSpan.input).toEqual({ query: 'AI news' });
    expect(providerSpan.output).toEqual({ answer: 'search results' });
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('nests under the step that delivers a deferred result, backdated to the call', async () => {
    const { agent, testExporter } = buildAgent(crossStepProviderToolModel());
    await runToCompletion(agent, testExporter);

    const [providerSpan] = testExporter.getSpansByType('provider_tool_call' as any);
    expect(providerSpan).toBeDefined();
    const stepSpans = testExporter.getSpansByType('model_step' as any);
    expect(stepSpans).toHaveLength(2);
    const resultStep = stepSpans.find(s => s.id === providerSpan.parentSpanId);
    expect(resultStep).toBeDefined();
    // The call was recorded during the first step, so the span starts before
    // the second (delivering) step does.
    expect(new Date(providerSpan.startTime!).getTime()).toBeLessThanOrEqual(new Date(resultStep!.startTime!).getTime());
    expect(providerSpan.output).toEqual({ answer: 'late results' });
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('anchors to AGENT_RUN when the result never arrives', async () => {
    const { agent, testExporter } = buildAgent(abandonedProviderToolModel());
    await runToCompletion(agent, testExporter);

    const [providerSpan] = testExporter.getSpansByType('provider_tool_call' as any);
    expect(providerSpan).toBeDefined();
    const [agentRunSpan] = testExporter.getSpansByType('agent_run' as any);
    expect(providerSpan.parentSpanId).toBe(agentRunSpan.id);
    expect(providerSpan.input).toEqual({ query: 'lost' });
    expect(providerSpan.output).toBeUndefined();
    expect(testExporter.getIncompleteSpans()).toHaveLength(0);
  });

  it('nests under the MODEL_STEP in the durable agent loop', async () => {
    const { agent, testExporter } = buildDurableAgent(sameStepProviderToolModel());
    await runToCompletion(agent, testExporter);

    const [providerSpan] = testExporter.getSpansByType('provider_tool_call' as any);
    expect(providerSpan).toBeDefined();
    const [stepSpan] = testExporter.getSpansByType('model_step' as any);
    expect(providerSpan.parentSpanId).toBe(stepSpan.id);
    expect(providerSpan.input).toEqual({ query: 'AI news' });
    expect(providerSpan.output).toEqual({ answer: 'search results' });
  });

  it('creates a single span for a deferred result in the durable agent loop', async () => {
    const { agent, testExporter } = buildDurableAgent(crossStepProviderToolModel());
    await runToCompletion(agent, testExporter);

    const providerSpans = testExporter.getSpansByType('provider_tool_call' as any);
    expect(providerSpans).toHaveLength(1);
    expect(providerSpans[0].output).toEqual({ answer: 'late results' });
  });
});

describe('MODEL_INFERENCE output', () => {
  const inferenceOutputs = (testExporter: TestExporter) =>
    testExporter
      .getSpansByType('model_inference' as any)
      .sort((a, b) => new Date(a.startTime!).getTime() - new Date(b.startTime!).getTime())
      .map(span => span.output);

  const loops = [
    ['agent loop', buildAgent],
    ['durable agent loop', buildDurableAgent],
  ] as const;

  it.each(loops)('keeps the reasoning and the provider tool result of a model call in the %s', async (_loop, build) => {
    const { agent, testExporter } = build(reasoningProviderToolModel());
    await runToCompletion(agent, testExporter);

    const [first, second] = inferenceOutputs(testExporter);
    expect(first).toMatchObject({
      reasoningText: 'Search first.',
      toolCalls: [{ toolCallId: 'srvtoolu_4', providerExecuted: true }, { toolCallId: 'call-client-1' }],
      toolResults: [{ toolCallId: 'srvtoolu_4', toolName: 'web_search', result: { answer: 'Sunny' } }],
    });
    expect(second).toEqual({ text: 'done', toolCalls: [] });
  });

  it.each(loops)('keeps the result of a provider tool the stream does not flag in the %s', async (_loop, build) => {
    const { agent, testExporter } = build(reasoningProviderToolModel({ flagged: false }), {
      tools: { get_weather: weatherTool, web_search: { type: 'provider', id: 'gateway.web_search', args: {} } },
    });
    await runToCompletion(agent, testExporter);

    expect(inferenceOutputs(testExporter)[0]).toMatchObject({
      toolCalls: [{ toolCallId: 'srvtoolu_4', providerExecuted: true }, { toolCallId: 'call-client-1' }],
      toolResults: [{ toolCallId: 'srvtoolu_4', toolName: 'web_search', result: { answer: 'Sunny' } }],
    });
  });

  const rejectStep: OutputProcessor = { id: 'reject-step', processOutputStep: async ({ abort }) => abort('rejected') };
  const rejections: [string, AgentOverrides][] = [
    ['an output processor rejects', { outputProcessors: [rejectStep] }],
    [
      'a response processor rejects',
      { inputProcessors: [{ id: 'reject-response', processLLMResponse: async ({ abort }) => abort('rejected') }] },
    ],
    [
      'an output processor fails on',
      {
        outputProcessors: [
          {
            id: 'fail-step',
            processOutputStep: async () => {
              throw new Error('processor failed');
            },
          },
        ],
      },
    ],
  ];

  describe.each(loops)('in the %s', (_loop, build) => {
    it('keeps usage but omits unapproved output when the caller cancels during a processor check', async () => {
      const controller = new AbortController();
      const { agent, testExporter } = build(reasoningProviderToolModel(), {
        outputProcessors: [
          {
            id: 'reject-on-cancellation',
            processOutputStep: async ({ abort }) => {
              controller.abort();
              abort('rejected');
            },
          },
        ],
      });
      await runToCompletion(agent, testExporter, controller.signal);

      expect(controller.signal.aborted).toBe(true);
      const spans = testExporter.getSpansByType(SpanType.MODEL_INFERENCE);
      expect(spans).toHaveLength(1);
      expect(spans[0]?.attributes?.usage).toMatchObject({ outputTokens: testUsage.outputTokens });
      expect(spans[0]?.output?.reasoningText).toBeUndefined();
      expect(spans[0]?.output?.toolResults).toBeUndefined();
      expect(spans[0]?.output?.toolCalls ?? []).toEqual([]);
    });

    it('keeps the outcome of a rejected step and drops its text from the model call', async () => {
      const { agent, testExporter } = build(sameStepProviderToolModel(), { outputProcessors: [rejectStep] });
      await runToCompletion(agent, testExporter);

      expect(inferenceOutputs(testExporter)).toEqual([{ text: '', toolCalls: [] }]);
      expect(testExporter.getSpansByType(SpanType.MODEL_STEP)).toMatchObject([
        {
          outcome: 'blocked',
          stopReason: 'guardrail',
          stopReasonContext: { processorId: 'reject-step' },
          attributes: { finishReason: 'tripwire' },
        },
      ]);
    });

    it.each(rejections)('drops the content of a response %s', async (_case, overrides) => {
      const { agent, testExporter } = build(reasoningProviderToolModel(), overrides);
      await runToCompletion(agent, testExporter);

      const [first] = inferenceOutputs(testExporter);
      expect(first?.reasoningText).toBeUndefined();
      expect(first?.toolResults).toBeUndefined();
      expect(first?.toolCalls ?? []).toEqual([]);
    });
  });

  it('drops the content of a response the caller cancels before a processor approves it in the durable agent loop', async () => {
    const controller = new AbortController();
    const { agent, testExporter } = buildDurableAgent(reasoningProviderToolModel(), {
      outputProcessors: [{ id: 'cancel-in-check', processOutputStep: async () => controller.abort() }],
    });
    await runToCompletion(agent, testExporter, controller.signal);

    const spans = testExporter.getSpansByType(SpanType.MODEL_INFERENCE);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes?.usage).toMatchObject({ outputTokens: testUsage.outputTokens });
    expect(spans[0]?.output).toBeUndefined();
    expect(testExporter.getSpansByType(SpanType.MODEL_STEP)[0]).toMatchObject({
      attributes: { usage: { outputTokens: testUsage.outputTokens }, finishReason: 'tool-calls' },
    });
  });

  it.each(loops)(
    'keeps a deferred provider tool result on the model call that delivers it in the %s',
    async (_loop, build) => {
      const { agent, testExporter } = build(crossStepProviderToolModel());
      await runToCompletion(agent, testExporter);

      const [first, second] = inferenceOutputs(testExporter);
      expect(first).not.toHaveProperty('toolResults');
      expect(second).toMatchObject({
        toolResults: [{ toolCallId: 'srvtoolu_2', toolName: 'web_search', result: { answer: 'late results' } }],
      });
    },
  );
});
