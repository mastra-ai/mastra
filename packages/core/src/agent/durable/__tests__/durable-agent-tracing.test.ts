/**
 * DurableAgent observability tracing tests.
 *
 * Durable runs used to create no AGENT_RUN span, so traces were dropped entirely.
 * These assert the durable path now opens an AGENT_RUN root with a MODEL_GENERATION
 * child for both DurableAgent and EventedAgent, and that agent-level input/output
 * processor_run spans nest under it instead of orphaning.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { noopLogger } from '../../../logger/noop-logger';
import { MastraTimeoutError } from '../../../loop/timeout';
import { Mastra } from '../../../mastra';
import type { ObservabilityEntrypoint, ObservabilityInstance } from '../../../observability';
import { getCurrentSpan } from '../../../observability/context-storage';
import { MastraModelOutput } from '../../../stream/base/output';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';

function createTextStreamModel(text: string) {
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
    }),
  });
}

describe('DurableAgent observability tracing', () => {
  let pubsub: EventEmitterPubSub;
  let spanIdCounter = 0;
  let createdSpans: any[] = [];
  let endGenerationCalls: any[] = [];
  let reportGenerationErrorCalls: any[] = [];

  beforeEach(() => {
    pubsub = new EventEmitterPubSub();
    spanIdCounter = 0;
    createdSpans = [];
    endGenerationCalls = [];
    reportGenerationErrorCalls = [];
  });

  afterEach(async () => {
    await pubsub.close();
  });

  function endMockSpanTree(span: any) {
    span.ended = true;
    for (const child of createdSpans.filter(candidate => candidate.parent === span)) {
      endMockSpanTree(child);
    }
  }

  function createMockSpan(type: string, parentSpan?: any): any {
    spanIdCounter += 1;
    const span: Record<string, any> = {
      id: `mock-${type}-id-${spanIdCounter}`,
      traceId: 'mock-trace-id',
      name: type,
      type,
      startTime: new Date(),
      isInternal: false,
      isEvent: false,
      isValid: true,
      isRootSpan: !parentSpan,
      parent: parentSpan,
      ended: false,
      end: vi.fn((opts?: { endTree?: boolean }) => {
        if (opts?.endTree) endMockSpanTree(span);
        else span.ended = true;
      }),
      error: vi.fn((opts?: { endTree?: boolean }) => {
        if (opts?.endTree) endMockSpanTree(span);
        else span.ended = true;
      }),
      update: vi.fn(),
      exportSpan: vi.fn(() => ({ id: span.id, type })),
      snapshot: vi.fn(() => ({ id: span.id, type })),
      getParentSpanId: vi.fn(() => parentSpan?.id),
      findParent: vi.fn(function (this: any, spanType: string) {
        let current: any = this.parent;
        while (current) {
          if (current.type === spanType) return current;
          current = current.parent;
        }
        return undefined;
      }),
      executeInContext: vi.fn(async (fn: () => Promise<any>) => fn()),
      executeInContextSync: vi.fn((fn: () => any) => fn()),
      get externalTraceId() {
        return 'mock-trace-id';
      },
      createTracker: vi.fn(() => ({
        getTracingContext: vi.fn(() => ({ currentSpan: span })),
        reportGenerationError: vi.fn((args: any) => {
          reportGenerationErrorCalls.push({ spanId: span.id, ...args });
        }),
        endGeneration: vi.fn((args: any) => {
          endGenerationCalls.push({ spanId: span.id, ...args });
        }),
        updateGeneration: vi.fn(),
        wrapStream: vi.fn(<T>(stream: T) => stream),
        startStep: vi.fn(),
        startInference: vi.fn(),
        updateStep: vi.fn(),
        setStepIndex: vi.fn(),
        setDeferStepClose: vi.fn(),
        setInferenceContext: vi.fn(),
        exportCurrentStep: vi.fn(),
        getPendingStepFinishPayload: vi.fn(),
      })),
      createChildSpan: vi.fn((opts: any) => createMockSpan(opts?.type ?? 'child', span)),
      createEventSpan: vi.fn((opts: any) => createMockSpan(opts?.type ?? 'event', span)),
      getCorrelationContext: vi.fn(),
      observabilityInstance: {},
    };
    createdSpans.push(span);
    return span;
  }

  async function spyOnSpans() {
    const agentSpans: any[] = [];
    const agentSpanOpts: any[] = [];
    const mod = await import('../../../observability/utils');
    const spy = vi.spyOn(mod, 'getOrCreateSpan').mockImplementation((opts: any) => {
      // Honour tracingContext.currentSpan as the parent so findParent walks resolve.
      const parent = opts?.tracingContext?.currentSpan;
      const span = createMockSpan(opts.type ?? 'unknown', parent);
      if (opts.type === 'agent_run') {
        agentSpans.push(span);
        agentSpanOpts.push(opts);
      }
      return span as any;
    });
    return { spy, agentSpans, agentSpanOpts };
  }

  /**
   * The durable finalization step ends MODEL_GENERATION via
   * `mastra.observability.getSelectedInstance().rebuildSpan(exportedSpan)`, so give the
   * agent a Mastra whose observability resolves exported span data back to our mock spans.
   */
  function registerWithMockObservability(agent: Agent, options?: { logger?: any }) {
    const instance = {
      rebuildSpan: vi.fn((data: any) => createdSpans.find(s => s.id === data?.id)),
      getConfig: vi.fn().mockReturnValue({ serviceName: 'test' }),
      getExporters: vi.fn().mockReturnValue([]),
      getSpanOutputProcessors: vi.fn().mockReturnValue([]),
      getLogger: vi.fn().mockReturnValue(undefined),
      getBridge: vi.fn().mockReturnValue(undefined),
      startSpan: vi.fn(),
      flush: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      __setLogger: vi.fn(),
      __setMastraEnvironment: vi.fn(),
    } as unknown as ObservabilityInstance;
    const observability: ObservabilityEntrypoint = {
      shutdown: vi.fn().mockResolvedValue(undefined),
      setMastraContext: vi.fn(),
      setLogger: vi.fn(),
      getSelectedInstance: vi.fn(() => instance),
      registerInstance: vi.fn(),
      getInstance: vi.fn(() => instance),
      getDefaultInstance: vi.fn(() => instance),
      listInstances: vi.fn(() => new Map([['default', instance]])),
      unregisterInstance: vi.fn().mockReturnValue(false),
      hasInstance: vi.fn().mockReturnValue(true),
      setConfigSelector: vi.fn(),
      clear: vi.fn(),
    };
    new Mastra({ logger: options?.logger ?? false, observability, agents: { [agent.id]: agent } });
  }

  function createToolCallThenTextModel() {
    let callCount = 0;
    return new MockLanguageModelV2({
      doStream: async () => {
        callCount += 1;
        const chunks =
          callCount === 1
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
                {
                  type: 'tool-call',
                  toolCallId: 'call_1',
                  toolName: 'get_weather',
                  input: JSON.stringify({ city: 'Paris' }),
                  providerExecuted: false,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
                { type: 'text-start', id: 'text-1' },
                { type: 'text-delta', id: 'text-1', delta: 'It is sunny in Paris.' },
                { type: 'text-end', id: 'text-1' },
                { type: 'finish', finishReason: 'stop', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } },
              ];
        return {
          stream: convertArrayToReadableStream(chunks as any),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
  }

  it('includes flattened tool calls in the MODEL_GENERATION endGeneration output (#24291)', async () => {
    const { spy } = await spyOnSpans();

    try {
      const baseAgent = new Agent({
        id: 'trace-agent-tool-calls',
        name: 'Trace Agent (tool calls)',
        instructions: 'You are a test assistant',
        model: createToolCallThenTextModel() as LanguageModelV2,
        tools: {
          get_weather: createTool({
            id: 'get_weather',
            description: 'Get the weather',
            inputSchema: z.object({ city: z.string() }),
            execute: async ({ city }) => ({ forecast: `Sunny in ${city}` }),
          }),
        },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
      registerWithMockObservability(durableAgent as unknown as Agent);

      const { output, cleanup } = await durableAgent.stream('What is the weather in Paris?');
      await output.consumeStream();

      await vi.waitFor(() =>
        expect(endGenerationCalls.find(call => call.output?.text === 'It is sunny in Paris.')).toBeDefined(),
      );
      const finalCall = endGenerationCalls.find(call => call.output?.text === 'It is sunny in Paris.');
      expect(finalCall.output.toolCalls).toEqual([
        { toolCallId: 'call_1', toolName: 'get_weather', args: { city: 'Paris' } },
      ]);

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('nests the resumed AGENT_RUN span under the suspended span instead of opening a second root (#25718)', async () => {
    const { spy, agentSpans, agentSpanOpts } = await spyOnSpans();

    try {
      const baseAgent = new Agent({
        id: 'trace-agent-resume',
        name: 'Trace Agent (resume)',
        instructions: 'You are a test assistant',
        model: createToolCallThenTextModel() as LanguageModelV2,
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
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
      registerWithMockObservability(durableAgent as unknown as Agent);

      const result = await durableAgent.stream('What is the weather in Paris?');
      for await (const chunk of result.fullStream) {
        if (chunk.type === 'tool-call-approval') break;
      }

      const resumed = await durableAgent.approveToolCall({ runId: result.runId });
      for await (const _chunk of resumed.fullStream) {
        // Drain the resumed segment.
      }

      expect(agentSpans).toHaveLength(2);
      const [original] = agentSpans;
      const resumedOpts = agentSpanOpts[1];
      expect(resumedOpts.name).toContain('(resumed)');
      expect(resumedOpts.resumeFrom).toMatchObject({ traceId: original.traceId, spanId: original.id });
      expect(resumedOpts.tracingOptions?.traceId).toBe(original.traceId);
      expect(resumedOpts.metadata?.resumedFromSpanId).toBe(original.id);
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('omits toolCalls from the MODEL_GENERATION endGeneration output for a text-only durable run', async () => {
    const { spy } = await spyOnSpans();

    try {
      const baseAgent = new Agent({
        id: 'trace-agent-text-only',
        name: 'Trace Agent (text only)',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
      registerWithMockObservability(durableAgent as unknown as Agent);

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      await vi.waitFor(() => expect(endGenerationCalls.find(call => call.output?.text === 'Hello')).toBeDefined());
      const finalCall = endGenerationCalls.find(call => call.output?.text === 'Hello');
      expect(finalCall.output.toolCalls).toBeUndefined();

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('opens an AGENT_RUN root span with a MODEL_GENERATION child for a durable run', async () => {
    const { spy, agentSpans } = await spyOnSpans();

    try {
      const baseAgent = new Agent({
        id: 'trace-agent',
        name: 'Trace Agent',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      // The durable path used to create no agent_run span at all.
      expect(agentSpans.length).toBe(1);

      const agentSpan = agentSpans[0];
      const childSpanTypes = agentSpan.createChildSpan.mock.calls.map((call: any[]) => call[0]?.type);
      expect(childSpanTypes).toContain('model_generation');

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('falls back to exportSpan() when the span has no snapshot() (older @mastra/observability)', async () => {
    const { spy, agentSpans } = await spyOnSpans();
    const original = spy.getMockImplementation()!;
    const stripSnapshot = (span: any) => {
      delete span.snapshot;
      const createChildSpan = span.createChildSpan;
      span.createChildSpan = vi.fn((opts: any) => stripSnapshot(createChildSpan(opts)));
      return span;
    };
    spy.mockImplementation((opts: any) => stripSnapshot(original(opts)));

    try {
      const baseAgent = new Agent({
        id: 'trace-agent',
        name: 'Trace Agent',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      expect(agentSpans.length).toBe(1);
      expect(agentSpans[0].exportSpan).toHaveBeenCalled();

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('runs the provider call inside the model span context (#25988)', async () => {
    const { spy } = await spyOnSpans();

    try {
      const observedSpanTypes: (string | undefined)[] = [];
      const model = createTextStreamModel('Hello');
      const originalDoStream = model.doStream.bind(model);
      model.doStream = async (options: any) => {
        observedSpanTypes.push(getCurrentSpan()?.type);
        return originalDoStream(options);
      };

      const baseAgent = new Agent({
        id: 'span-context-agent',
        name: 'Span Context Agent',
        instructions: 'You are a test assistant',
        model: model as LanguageModelV2,
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });
      registerWithMockObservability(durableAgent as unknown as Agent);

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      // The mock tracker exposes the MODEL_GENERATION span as its current span.
      expect(observedSpanTypes).toEqual(['model_generation']);

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('opens an AGENT_RUN span for an evented (fire-and-forget) run too', async () => {
    const { spy, agentSpans } = await spyOnSpans();

    try {
      const baseAgent = new Agent({
        id: 'evented-trace-agent',
        name: 'Evented Trace Agent',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
      });
      const eventedAgent = createEventedAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await eventedAgent.stream('Hi');
      await output.consumeStream();

      expect(agentSpans.length).toBe(1);
      const childSpanTypes = agentSpans[0].createChildSpan.mock.calls.map((call: any[]) => call[0]?.type);
      expect(childSpanTypes).toContain('model_generation');

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('ends the AGENT_RUN span when a run-start input processor throws', async () => {
    const { spy, agentSpans } = await spyOnSpans();

    try {
      for (const engine of ['durable', 'evented'] as const) {
        const baseAgent = new Agent({
          id: `${engine}-trace-agent-input-error`,
          name: 'Trace Agent (input error)',
          instructions: 'You are a test assistant',
          model: createTextStreamModel('unreachable') as LanguageModelV2,
          inputProcessors: [
            {
              id: 'throwing-input-processor',
              processInput: () => {
                throw new Error('guardrail exploded');
              },
            },
          ],
        });
        const wrappedAgent =
          engine === 'durable'
            ? createDurableAgent({ agent: baseAgent, pubsub })
            : createEventedAgent({ agent: baseAgent, pubsub });

        await expect(wrappedAgent.stream('Hi'), engine).rejects.toMatchObject({
          id: 'AGENT_INPUT_PROCESSOR_ERROR',
          message: '[Agent:Trace Agent (input error)] - Input processor error',
        });

        expect(agentSpans, engine).toHaveLength(1);
        expect(agentSpans[0].error, engine).toHaveBeenCalledTimes(1);
        expect(agentSpans[0].error, engine).toHaveBeenCalledWith({
          error: expect.objectContaining({
            id: 'AGENT_INPUT_PROCESSOR_ERROR',
            message: '[Agent:Trace Agent (input error)] - Input processor error',
          }),
          outcome: 'error',
          stopReason: 'runtime_error',
          stopReasonContext: null,
          endTree: true,
        });

        const agentTraceSpans = createdSpans.filter(span => {
          let current = span;
          while (current) {
            if (current === agentSpans[0]) return true;
            current = current.parent;
          }
          return false;
        });
        expect(
          agentTraceSpans.map(span => span.type),
          engine,
        ).toContain('processor_run');
        expect(
          agentTraceSpans.every(span => span.ended),
          engine,
        ).toBe(true);

        agentSpans.length = 0;
        createdSpans = [];
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('parents agent-level input processor spans to AGENT_RUN', async () => {
    const { spy, agentSpans } = await spyOnSpans();

    try {
      const inputProcessor = {
        id: 'test-input-processor',
        processInput: async ({ messageList }: any) => messageList,
      };

      const baseAgent = new Agent({
        id: 'trace-agent-input-proc',
        name: 'Trace Agent (input proc)',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
        inputProcessors: [inputProcessor as any],
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      expect(agentSpans.length).toBe(1);
      const inputProcessorSpanCall = agentSpans[0].createChildSpan.mock.calls.find(
        (call: any[]) => call[0]?.type === 'processor_run' && call[0]?.name === 'input processor: test-input-processor',
      );
      expect(inputProcessorSpanCall).toBeDefined();

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('parents agent-level output processor spans to AGENT_RUN', async () => {
    const { spy, agentSpans } = await spyOnSpans();

    try {
      const outputProcessor = {
        id: 'test-output-processor',
        processOutputResult: async ({ messageList }: any) => messageList,
      };

      const baseAgent = new Agent({
        id: 'trace-agent-output-proc',
        name: 'Trace Agent (output proc)',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
        outputProcessors: [outputProcessor as any],
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      expect(agentSpans.length).toBe(1);
      // The output-processor workflow step's tracingContext walks up to AGENT_RUN
      // via findParent, so the resulting processor_run span hangs directly off it.
      const outputProcessorSpanCall = agentSpans[0].createChildSpan.mock.calls.find(
        (call: any[]) =>
          call[0]?.type === 'processor_run' && call[0]?.name === 'output processor: test-output-processor',
      );
      expect(outputProcessorSpanCall).toBeDefined();

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('parents agent-level output STEP processor spans to AGENT_RUN', async () => {
    // Regression for #19312: the per-step `runProcessOutputStep` call in the durable
    // llm-execution step omitted `tracingContext`, so `output step processor` spans were
    // created parentless (one orphan root per LLM step). This asserts they nest under
    // AGENT_RUN like the input-step and non-durable paths do.
    const { spy, agentSpans } = await spyOnSpans();

    try {
      const processOutputStep = vi.fn(async () => undefined);
      const outputStepProcessor = {
        id: 'test-output-step-processor',
        processOutputStep,
      };

      const baseAgent = new Agent({
        id: 'trace-agent-output-step-proc',
        name: 'Trace Agent (output step proc)',
        instructions: 'You are a test assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
        outputProcessors: [outputStepProcessor as any],
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi');
      await output.consumeStream();

      expect(agentSpans.length).toBe(1);
      // The per-step output processor runs inside the durable workflow step, so the span
      // may be an indirect descendant of AGENT_RUN. The regression was an orphan root span.
      expect(processOutputStep).toHaveBeenCalled();
      let outputStepProcessorSpan: any;
      for (const span of createdSpans) {
        const callIndex = span.createChildSpan.mock.calls.findIndex(
          (call: any[]) =>
            call[0]?.type === 'processor_run' && call[0]?.name === 'output step processor: test-output-step-processor',
        );
        if (callIndex !== -1) {
          outputStepProcessorSpan = span.createChildSpan.mock.results[callIndex]?.value;
          break;
        }
      }
      expect(outputStepProcessorSpan).toBeDefined();
      expect(outputStepProcessorSpan.findParent('agent_run')).toBe(agentSpans[0]);

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('parents the output processor spans of the total-deadline save to AGENT_RUN', async () => {
    const { spy, agentSpans } = await spyOnSpans();

    try {
      const processOutputStep = vi.fn(async () => undefined);
      const processOutputResult = vi.fn(async ({ messageList }: any) => messageList);
      const outputProcessor = { id: 'deadline-processor', processOutputStep, processOutputResult };
      // The reply streams some text, then stalls past the total deadline.
      const model = new MockLanguageModelV2({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'PARTIAL ' });
            },
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        }),
      });

      const baseAgent = new Agent({
        id: 'trace-agent-deadline',
        name: 'Trace Agent (deadline)',
        instructions: 'You are a test assistant',
        model: model as LanguageModelV2,
        outputProcessors: [outputProcessor as any],
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi', { modelSettings: { timeout: { totalMs: 300 } } });
      await output.consumeStream().catch(() => {});
      await vi.waitFor(() => expect(processOutputResult).toHaveBeenCalled());

      expect(agentSpans.length).toBe(1);
      for (const name of ['output step processor: deadline-processor', 'output processor: deadline-processor']) {
        let processorSpan: any;
        for (const span of createdSpans) {
          const callIndex = span.createChildSpan.mock.calls.findIndex(
            (call: any[]) => call[0]?.type === 'processor_run' && call[0]?.name === name,
          );
          if (callIndex !== -1) processorSpan = span.createChildSpan.mock.results[callIndex]?.value;
        }
        expect(processorSpan, name).toBeDefined();
        expect(processorSpan.findParent('agent_run'), name).toBe(agentSpans[0]);
      }

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('forwards AGENT_RUN attributes, metadata and tracingPolicy to match non-durable parity', async () => {
    const { spy, agentSpanOpts } = await spyOnSpans();

    try {
      const policy = { internal: 'ALL' } as any;
      const baseAgent = new Agent({
        id: 'trace-agent-attrs',
        name: 'Trace Agent (attrs)',
        instructions: 'You are a helpful assistant',
        model: createTextStreamModel('Hello') as LanguageModelV2,
        options: { tracingPolicy: policy },
      });
      const durableAgent = createDurableAgent({ agent: baseAgent, pubsub });

      const { output, cleanup } = await durableAgent.stream('Hi', {
        memory: { thread: 'thread-trace-1', resource: 'resource-trace-1' },
      });
      await output.consumeStream();

      expect(agentSpanOpts.length).toBe(1);
      const opts = agentSpanOpts[0];
      expect(opts.name).toBe(`agent run: 'trace-agent-attrs'`);
      // attributes parity
      expect(opts.attributes?.conversationId).toBe('thread-trace-1');
      expect(opts.attributes?.instructions).toBe('You are a helpful assistant');
      // metadata parity
      expect(opts.metadata?.runId).toBeDefined();
      expect(opts.metadata?.threadId).toBe('thread-trace-1');
      expect(opts.metadata?.resourceId).toBe('resource-trace-1');
      // tracingPolicy parity — forwarded straight through from the wrapped agent
      expect(opts.tracingPolicy).toBe(policy);

      cleanup();
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  /**
   * #30918 — a caller cancellation must not be reported as a failure.
   *
   * Stopping a durable run returned a clean `reason: 'abort'` outcome while the
   * LLM step still emitted an error-level `Error processing LLM stream` log and
   * reported a generation error to observability. Both branches that can end a
   * model stream — the iterator catch and the captured `outputStream.error`
   * check — ran their failure logging/telemetry before classifying the abort.
   * These regressions prove the classification now precedes the side effects,
   * while a total run-budget expiry and a genuine provider failure stay errors.
   */
  describe('stream error classification (#30918)', () => {
    type RecordingLogger = { error: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> } & typeof noopLogger;

    // A plain-object logger with the observability adapter contract absent, like
    // the other core suites' mock loggers; Mastra wraps it without dropping calls.
    function createRecordingLogger(): RecordingLogger {
      return { ...noopLogger, error: vi.fn(), debug: vi.fn() };
    }

    function messagesFor(logger: RecordingLogger, method: 'error' | 'debug') {
      return logger[method].mock.calls.map((call: any[]) => call[0]);
    }

    function abortError(name = 'AbortError') {
      const error = new Error('Aborted');
      error.name = name;
      return error;
    }

    function createTracingAgent(id: string, model: LanguageModelV2) {
      const baseAgent = new Agent({ id, name: id, instructions: 'You are a test assistant', model });
      return createDurableAgent({ agent: baseAgent, pubsub });
    }

    async function drain(stream: ReadableStream<any>) {
      const out: any[] = [];
      for await (const chunk of stream) out.push(chunk);
      return out;
    }

    const finishReasonOf = (chunks: any[]) => chunks.find((c: any) => c.type === 'finish')?.payload?.stepResult?.reason;

    /**
     * Streams a partial answer, then holds the stream open and errors with the
     * supplied error once the caller signal fires — the shape of a real provider
     * abort. `modelCalled` resolves only after the abort listener is attached.
     */
    function createHeldAbortableModel(errorFactory: () => Error) {
      const { promise: modelCalled, resolve: markModelCalled } = Promise.withResolvers<void>();
      const model = new MockLanguageModelV2({
        doStream: async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
          if (abortSignal?.aborted) throw errorFactory();
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({
                  type: 'response-metadata',
                  id: 'id-0',
                  modelId: 'mock-model-id',
                  timestamp: new Date(0),
                });
                controller.enqueue({ type: 'text-start', id: 'text-1' });
                controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'partial answer' });
                abortSignal?.addEventListener('abort', () => controller.error(errorFactory()), { once: true });
                markModelCalled();
              },
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        },
      });
      return { model, modelCalled };
    }

    /** Streams a partial answer, then errors the stream with the supplied error. */
    function createErroringStreamModel(error: Error) {
      return new MockLanguageModelV2({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({
                type: 'response-metadata',
                id: 'id-0',
                modelId: 'mock-model-id',
                timestamp: new Date(0),
              });
              controller.enqueue({ type: 'text-start', id: 'text-1' });
              controller.error(error);
            },
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        }),
      });
    }

    it('keeps a caller abort out of the error log and generation-failure telemetry (AbortError)', async () => {
      const { spy } = await spyOnSpans();
      try {
        const logger = createRecordingLogger();
        const { model, modelCalled } = createHeldAbortableModel(() => abortError());
        const durableAgent = createTracingAgent('trace-agent-caller-abort', model as LanguageModelV2);
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const controller = new AbortController();
        const result = await durableAgent.stream('Go', {
          abortSignal: controller.signal,
          modelSettings: { timeout: { totalMs: 30_000 } },
        });
        await modelCalled;
        controller.abort();

        const chunks = await drain(result.fullStream);

        // The clean abort outcome is preserved, not just the log spy.
        expect(finishReasonOf(chunks)).toBe('abort');
        expect(messagesFor(logger, 'error')).not.toContain('Error processing LLM stream');
        expect(messagesFor(logger, 'error')).not.toContain('Stream captured error');
        expect(reportGenerationErrorCalls).toHaveLength(0);
        expect(
          messagesFor(logger, 'debug').some(m => m === 'LLM stream aborted' || m === 'Captured LLM stream aborted'),
        ).toBe(true);
      } finally {
        spy.mockRestore();
      }
    }, 30000);

    it('treats any error from an aborted caller as a cancellation, not only AbortError-named ones', async () => {
      const { spy } = await spyOnSpans();
      try {
        const logger = createRecordingLogger();
        // A generic error name: the aborted signal alone must classify the abort.
        const { model, modelCalled } = createHeldAbortableModel(() => new Error('kaboom'));
        const durableAgent = createTracingAgent('trace-agent-caller-abort-generic', model as LanguageModelV2);
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const controller = new AbortController();
        const result = await durableAgent.stream('Go', {
          abortSignal: controller.signal,
          modelSettings: { timeout: { totalMs: 30_000 } },
        });
        await modelCalled;
        controller.abort();

        const chunks = await drain(result.fullStream);

        expect(finishReasonOf(chunks)).toBe('abort');
        expect(messagesFor(logger, 'error')).not.toContain('Error processing LLM stream');
        expect(messagesFor(logger, 'error')).not.toContain('Stream captured error');
        expect(reportGenerationErrorCalls).toHaveLength(0);
        expect(
          messagesFor(logger, 'debug').some(m => m === 'LLM stream aborted' || m === 'Captured LLM stream aborted'),
        ).toBe(true);
      } finally {
        spy.mockRestore();
      }
    }, 30000);

    it('keeps a captured stream abort out of the error log and generation-failure telemetry', async () => {
      const { spy } = await spyOnSpans();
      // The captured branch (`outputStream.error` after a clean iterator) only
      // fires when MastraModelOutput swallowed an error the iterator never saw;
      // there is no deterministic model shape for it, so inject it per-instance.
      const original = MastraModelOutput.prototype as any;
      const originalGetBaseStream = original._getBaseStream;
      const injected = abortError();
      const getBaseStreamSpy = vi.spyOn(original, '_getBaseStream').mockImplementation(function (this: any) {
        Object.defineProperty(this, 'error', { get: () => injected, configurable: true });
        return originalGetBaseStream.call(this);
      });

      try {
        const logger = createRecordingLogger();
        const durableAgent = createTracingAgent(
          'trace-agent-captured-abort',
          createTextStreamModel('hi') as LanguageModelV2,
        );
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const result = await durableAgent.stream('Go');
        const chunks = await drain(result.fullStream);

        expect(finishReasonOf(chunks)).toBe('abort');
        expect(messagesFor(logger, 'error')).not.toContain('Stream captured error');
        expect(reportGenerationErrorCalls).toHaveLength(0);
        expect(messagesFor(logger, 'debug')).toContain('Captured LLM stream aborted');
      } finally {
        getBaseStreamSpy.mockRestore();
        spy.mockRestore();
      }
    }, 30000);

    it('keeps an AbortError-named stream failure out of the error log and generation-failure telemetry', async () => {
      const { spy } = await spyOnSpans();
      try {
        const logger = createRecordingLogger();
        // No caller abort and no timeout: a provider that itself aborts the
        // stream (canonical AbortError name) must still classify as a cancel.
        const durableAgent = createTracingAgent(
          'trace-agent-stream-abort-error',
          createErroringStreamModel(abortError()) as LanguageModelV2,
        );
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const result = await durableAgent.stream('Go');
        const chunks = await drain(result.fullStream);

        expect(finishReasonOf(chunks)).toBe('abort');
        expect(messagesFor(logger, 'error')).not.toContain('Error processing LLM stream');
        expect(reportGenerationErrorCalls).toHaveLength(0);
        expect(messagesFor(logger, 'debug')).toContain('LLM stream aborted');
      } finally {
        spy.mockRestore();
      }
    }, 30000);

    it('surfaces a total-budget timeout rather than a clean abort when a stalled stream never settles', async () => {
      const { spy } = await spyOnSpans();
      try {
        const logger = createRecordingLogger();
        // A stream that never settles + an armed total budget. The deadline race
        // rejects the model call, so this exits through the outer fatal-timeout
        // path rather than the iterator catch, yet it must still stay a failure
        // rather than a suppressed caller abort.
        const model = new MockLanguageModelV2({
          doStream: async () => new Promise<any>(() => {}),
        });
        const durableAgent = createTracingAgent('trace-agent-total-timeout', model as LanguageModelV2);
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const result = await durableAgent.stream('Go', { modelSettings: { timeout: { totalMs: 150 } } });
        const chunks = await drain(result.fullStream);

        expect(chunks.some((c: any) => c.type === 'error' && c.payload?.error?.name === 'MastraTimeoutError')).toBe(
          true,
        );
        expect(finishReasonOf(chunks)).not.toBe('abort');
      } finally {
        spy.mockRestore();
      }
    }, 30000);

    it('classifies a deadline abort as a failure even when the stream surfaces an AbortError', async () => {
      const { spy } = await spyOnSpans();
      try {
        const logger = createRecordingLogger();
        // The internal deadline aborts the run signal with a total
        // `MastraTimeoutError` while the model surfaces an `AbortError`. Timeout
        // classification must take precedence over caller-abort suppression.
        const controller = new AbortController();
        const { model, modelCalled } = createHeldAbortableModel(() => abortError());
        const durableAgent = createTracingAgent('trace-agent-deadline-precedence', model as LanguageModelV2);
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const result = await durableAgent.stream('Go', { abortSignal: controller.signal });
        await modelCalled;
        controller.abort(new MastraTimeoutError({ timeoutType: 'total', timeoutMs: 150 }));
        const chunks = await drain(result.fullStream);

        expect(chunks.some((c: any) => c.type === 'error' && c.payload?.error?.name === 'MastraTimeoutError')).toBe(
          true,
        );
        expect(finishReasonOf(chunks)).not.toBe('abort');
        // The changed branches classify the run-level deadline ahead of the
        // AbortError, so the failure is still logged (via either the iterator
        // catch or the captured-error check) before it routes to the fatal path,
        // and still reported to observability.
        expect(
          messagesFor(logger, 'error').some(m => m === 'Error processing LLM stream' || m === 'Stream captured error'),
        ).toBe(true);
        expect(reportGenerationErrorCalls.length).toBeGreaterThan(0);
      } finally {
        spy.mockRestore();
      }
    }, 30000);

    it('still logs and reports a generation failure for a genuine provider stream error', async () => {
      const { spy } = await spyOnSpans();
      try {
        const logger = createRecordingLogger();
        const durableAgent = createTracingAgent(
          'trace-agent-provider-error',
          createErroringStreamModel(new Error('provider exploded')) as LanguageModelV2,
        );
        registerWithMockObservability(durableAgent as unknown as Agent, { logger });

        const result = await durableAgent.stream('Go');
        const chunks = await drain(result.fullStream);

        expect(messagesFor(logger, 'error')).toContain('Error processing LLM stream');
        expect(reportGenerationErrorCalls.length).toBeGreaterThan(0);
        // A provider failure is not reported as a clean caller abort.
        expect(finishReasonOf(chunks)).not.toBe('abort');
      } finally {
        spy.mockRestore();
      }
    }, 30000);
  });
});
