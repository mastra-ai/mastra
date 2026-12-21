import type { AnyExportedSpan, ExportedFeedback, FeedbackEvent } from '@mastra/core/observability';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { __setObservabilityFeaturesForTest } from './features';
import type { PosthogExporterConfig } from './tracing';
import { PosthogExporter } from './tracing';

// Mock PostHog client
const mockCapture = vi.fn();
const mockLegacyCapture = vi.fn();
const mockShutdown = vi.fn();
const mockPostHogConstructor = vi.fn();

vi.mock('posthog-node', () => {
  return {
    PostHog: class {
      constructor(...args: any[]) {
        mockPostHogConstructor(...args);
      }
      captureAi = mockCapture;
      capture = mockLegacyCapture;
      shutdown = mockShutdown;
    },
  };
});

class TestPosthogExporter extends PosthogExporter {
  _getTraceData(traceId: string) {
    return this.getTraceData({ traceId, method: 'test' });
  }

  get _traceMapSize(): number {
    return this.traceMapSize();
  }
}

describe('PosthogExporter', () => {
  let exporter: TestPosthogExporter;
  const validConfig: PosthogExporterConfig = {
    apiKey: 'test-key',
    logLevel: 'debug',
    // Short cleanup delay for faster tests
    traceCleanupDelayMs: 10,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // Default to the older pairing, where MODEL_GENERATION is the model call.
    // The MODEL_INFERENCE mapping is covered in its own describe block.
    __setObservabilityFeaturesForTest(undefined);
  });

  afterEach(async () => {
    if (exporter) {
      await exporter.shutdown();
    }
    vi.useRealTimers();
  });

  describe('Spans rebuilt from another process', () => {
    it('nests the children of a rebuilt root under the trace', async () => {
      exporter = new TestPosthogExporter(validConfig);
      const root = createSpan({ id: 'root', traceId: 'trace-1', type: SpanType.WORKFLOW_RUN });
      const child = createSpan({ id: 'step', traceId: 'trace-1', type: SpanType.WORKFLOW_STEP, parentSpanId: 'root' });

      await exporter.onSpanRebuilt(root);
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: child });
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: child });

      // The other process captured the $ai_trace; a child of the root points at the trace id, not at the root span id
      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_span',
          properties: expect.objectContaining({ $ai_span_id: 'step', $ai_parent_id: 'trace-1' }),
        }),
      );
    });
  });

  // --- Initialization Tests ---
  describe('Initialization', () => {
    it('should initialize with valid config', () => {
      exporter = new TestPosthogExporter(validConfig);
      expect(mockPostHogConstructor).toHaveBeenCalledWith(
        'test-key',
        expect.objectContaining({
          host: 'https://us.i.posthog.com',
          flushAt: 20,
          flushInterval: 10000,
        }),
      );
    });

    it('should disable when missing API key', () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      exporter = new TestPosthogExporter({ apiKey: '' });
      expect(mockPostHogConstructor).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('should use custom host if provided', () => {
      exporter = new TestPosthogExporter({ ...validConfig, host: 'https://eu.i.posthog.com' });
      expect(mockPostHogConstructor).toHaveBeenCalledWith(
        'test-key',
        expect.objectContaining({
          host: 'https://eu.i.posthog.com',
        }),
      );
    });

    it('should auto-configure serverless defaults', () => {
      exporter = new TestPosthogExporter({ ...validConfig, serverless: true });
      expect(mockPostHogConstructor).toHaveBeenCalledWith(
        'test-key',
        expect.objectContaining({
          flushAt: 10,
          flushInterval: 2000,
        }),
      );
    });

    it('should allow manual overrides in serverless mode', () => {
      exporter = new TestPosthogExporter({
        ...validConfig,
        serverless: true,
        flushAt: 50,
      });
      expect(mockPostHogConstructor).toHaveBeenCalledWith(
        'test-key',
        expect.objectContaining({
          flushAt: 50,
          flushInterval: 2000,
        }),
      );
    });
  });

  // --- Span Lifecycle Tests ---
  describe('Span Lifecycle', () => {
    const startTime = new Date();
    const mockSpan: AnyExportedSpan = {
      id: 'span-1',
      traceId: 'trace-1',
      type: SpanType.GENERIC,
      name: 'test-span',
      startTime,
      endTime: new Date(startTime.getTime() + 100),
      attributes: {},
      metadata: {},
      isRootSpan: false,
      isEvent: false,
    };

    it('should cache span on start', async () => {
      exporter = new TestPosthogExporter(validConfig);

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: mockSpan,
      });

      const traceData = exporter._getTraceData(mockSpan.traceId);
      expect(traceData.hasSpan({ spanId: mockSpan.id })).toBe(true);
    });

    it('should capture event on end', async () => {
      exporter = new TestPosthogExporter(validConfig);

      // Start
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: mockSpan,
      });

      // End
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: mockSpan,
      });

      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_span',
          distinctId: 'anonymous',
          properties: expect.objectContaining({
            $ai_trace_id: mockSpan.traceId,
            $ai_span_id: mockSpan.id,
            $ai_latency: expect.closeTo(0.1, 1), // ~0.1s
          }),
        }),
      );
    });

    it('sends events through the dedicated AI capture endpoint, never the analytics endpoint', async () => {
      exporter = new TestPosthogExporter(validConfig);

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: mockSpan,
      });
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: mockSpan,
      });

      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockLegacyCapture).not.toHaveBeenCalled();
    });

    it('should cleanup span from cache after capture', async () => {
      exporter = new TestPosthogExporter(validConfig);

      // Start
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: mockSpan,
      });

      const traceData = exporter._getTraceData(mockSpan.traceId);

      // End
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: mockSpan,
      });

      // Wait for cleanup delay (config uses 10ms)
      await vi.advanceTimersByTimeAsync(20);

      // Trace should be cleaned up since this was the only active span
      // (traceData is always created if it doesn't exist, but the old object
      // should have been cleaned up.)
      const newTraceData = exporter._getTraceData(mockSpan.traceId);
      expect(traceData).not.toBe(newTraceData);
    });
  });

  // --- Distinct ID Resolution Tests ---
  describe('MCP server request caller context', () => {
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

    it('keeps the caller context on the $ai_trace event of a served MCP request', async () => {
      exporter = new TestPosthogExporter(validConfig);
      const span = createSpan({
        type: SpanType.MCP_SERVER_REQUEST,
        name: 'tools/call echo',
        attributes: {
          mcpMethod: 'tools/call',
          mcpServer: 'orders',
          callerTraceparent: traceparent,
          callerTracestate: 'v=1',
        },
      } as Partial<AnyExportedSpan>);

      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: span });
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: span });

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_trace',
          properties: expect.objectContaining({ callerTraceparent: traceparent, callerTracestate: 'v=1' }),
        }),
      );
    });

    it('adds no caller properties to other root spans', async () => {
      exporter = new TestPosthogExporter(validConfig);
      const span = createSpan({ type: SpanType.AGENT_RUN, attributes: { callerTraceparent: traceparent } as any });

      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: span });
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: span });

      expect(mockCapture.mock.calls[0]![0].properties).not.toHaveProperty('callerTraceparent');
    });
  });

  describe('Distinct ID Resolution', () => {
    it('should use userId from metadata if present', async () => {
      exporter = new TestPosthogExporter(validConfig);
      const spanWithUser = createSpan({ metadata: { userId: 'user-123' } });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: spanWithUser,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: spanWithUser,
      });

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          distinctId: 'user-123',
        }),
      );
    });

    it('should use configured defaultDistinctId', async () => {
      exporter = new TestPosthogExporter({ ...validConfig, defaultDistinctId: 'system' });
      const spanNoUser = createSpan();

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: spanNoUser,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: spanNoUser,
      });

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          distinctId: 'system',
        }),
      );
    });
  });

  // --- Cleanup Tests ---
  describe('Cleanup', () => {
    it('should clear resources on shutdown', async () => {
      exporter = new TestPosthogExporter(validConfig);

      // Add some data
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: createSpan(),
      });

      await exporter.shutdown();

      expect(mockShutdown).toHaveBeenCalled();
      expect(exporter._traceMapSize).toBe(0);
    });

    it('should send nothing for a span whose end is dropped', async () => {
      exporter = new TestPosthogExporter(validConfig);
      const exportedSpan = createSpan();
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan });

      await exporter.onSpanFilteredEvent({
        type: 'span_filtered',
        traceId: exportedSpan.traceId,
        spanId: exportedSpan.id,
        endTime: new Date(),
      });
      await exporter.shutdown();

      expect(mockCapture).not.toHaveBeenCalled();
    });
  });

  // --- Priority 1: Core Functionality ---
  describe('Span Type Mapping', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should map MODEL_GENERATION to $ai_generation (non-root)', async () => {
      // Use non-root span since root spans only send $ai_trace
      const generation = createSpan({ type: SpanType.MODEL_GENERATION, parentSpanId: 'parent-1' });
      await exportSpanLifecycle(exporter, generation);

      expect(mockCapture).toHaveBeenCalledWith(expect.objectContaining({ event: '$ai_generation' }));
    });

    describe('with MODEL_INFERENCE spans', () => {
      beforeEach(() => {
        __setObservabilityFeaturesForTest(new Set(['model-inference-span']));
      });

      const traceId = 'trace-inference';
      const usage = { inputTokens: 10, outputTokens: 5 };
      const generationMessages = [
        { role: 'system', content: 'You are helpful' },
        { role: 'user', content: 'Weather in Paris and Rome?' },
      ];
      const generation = createSpan({
        id: 'generation',
        traceId,
        parentSpanId: 'agent-run',
        type: SpanType.MODEL_GENERATION,
        input: { messages: generationMessages },
        attributes: {
          model: 'gpt-4o',
          provider: 'openai',
          usage: { inputTokens: 20, outputTokens: 10 },
          tools: [
            { type: 'function', name: 'a' },
            { type: 'function', name: 'hidden' },
          ],
        },
      });

      interface ToolCallFixture {
        id: string;
        name: string;
        args: Record<string, unknown>;
        result?: unknown;
        error?: string;
        /**
         * Export as a provider-executed PROVIDER_TOOL_CALL span. `success` is
         * omitted when the span ended without a result.
         */
        provider?: { success?: boolean };
        /** Milliseconds after the step started that the tool started. */
        startedAfter: number;
      }
      interface CallFixture {
        offered: string[];
        text?: string;
        toolCalls?: ToolCallFixture[];
        /**
         * The step a run stopped in, replayed when it resumes: no provider call was made,
         * so it has no inference. `without-step` is the same step with MODEL_STEP spans excluded.
         */
        replayed?: 'with-step' | 'without-step';
        /** Older core or observability packages still export an inference for the replayed step. */
        replayedInference?: boolean;
        /** The end of the inference is exported after the end of its step. */
        inferenceExportedLast?: boolean;
      }

      /**
       * Exports generation → step → inference (+ tools) per call in the order the
       * loop emits them: the inference ends, then its tools run, then the step ends.
       */
      async function exportGeneration(calls: CallFixture[], metadata: Record<string, unknown> = {}) {
        const { output: _output, endTime: _endTime, ...startedGeneration } = generation;
        await exporter.exportTracingEvent({
          type: TracingEventType.SPAN_STARTED,
          exportedSpan: { ...startedGeneration, metadata } as AnyExportedSpan,
        });
        for (const [step, call] of calls.entries()) {
          const output = {
            text: call.text ?? '',
            toolCalls: (call.toolCalls ?? []).map(tc => ({ toolCallId: tc.id, toolName: tc.name, args: tc.args })),
          };
          // A replayed step is over before the next call starts.
          const ended = call.replayed ? { endTime: new Date() } : {};
          const stepSpan = createSpan({
            id: `step-${step}`,
            traceId,
            parentSpanId: generation.id,
            type: SpanType.MODEL_STEP,
            output,
            ...ended,
          });
          const inferenceSpan = createSpan({
            id: `inference-${step}`,
            traceId,
            parentSpanId: call.replayed === 'without-step' ? generation.id : stepSpan.id,
            type: SpanType.MODEL_INFERENCE,
            output,
            ...(call.replayed ? { startTime: new Date() } : {}),
            attributes: {
              model: 'gpt-4o',
              provider: 'openai',
              usage,
              tools: call.offered.map(name => ({ type: 'function', name })),
            },
          });
          const exportsStep = call.replayed !== 'without-step';
          const endInference = () =>
            exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: inferenceSpan });
          if (exportsStep) {
            await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: stepSpan });
          }
          if (!call.replayed) {
            await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: inferenceSpan });
            if (!call.inferenceExportedLast) await endInference();
          }
          // Tools run in parallel; they end in array order but started at `startedAfter`.
          const toolSpans = (call.toolCalls ?? []).map(tc =>
            createSpan({
              id: `tool-${tc.id}`,
              traceId,
              parentSpanId: exportsStep ? stepSpan.id : generation.id,
              type: tc.provider ? SpanType.PROVIDER_TOOL_CALL : SpanType.TOOL_CALL,
              name: `tool: '${tc.name}'`,
              entityName: tc.name,
              startTime: new Date(stepSpan.startTime.getTime() + tc.startedAfter),
              input: tc.args,
              output: tc.result,
              ...(tc.error ? { errorInfo: { message: tc.error } } : {}),
              attributes: {
                toolCallId: tc.id,
                ...(tc.provider?.success !== undefined ? { success: tc.provider.success } : {}),
              },
              ...ended,
            }),
          );
          for (const toolSpan of toolSpans) {
            await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: toolSpan });
          }
          for (const toolSpan of toolSpans) {
            await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: toolSpan });
          }
          if (call.replayedInference) {
            await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: inferenceSpan });
            await endInference();
          }
          if (exportsStep) {
            await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: stepSpan });
          }
          if (call.inferenceExportedLast) await endInference();
        }
        await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: generation });
      }

      const captured = (event: string) =>
        mockCapture.mock.calls.map(([message]) => message).filter(message => message.event === event);

      const systemAndUser = [
        { role: 'system', content: [{ type: 'text', text: 'You are helpful' }] },
        { role: 'user', content: [{ type: 'text', text: 'Weather in Paris and Rome?' }] },
      ];

      it('should export one $ai_generation per provider call with the tools sent on that call', async () => {
        await exportGeneration([
          { offered: ['a'], text: 'answer 0' },
          { offered: ['hidden'], text: 'answer 1' },
        ]);

        const generations = captured('$ai_generation');
        expect(generations.map(message => message.properties.$ai_generation_id)).toEqual([
          'inference-0',
          'inference-1',
        ]);
        expect(generations.map(message => message.properties.$ai_tools.map((tool: any) => tool.function.name))).toEqual(
          [['a'], ['hidden']],
        );
        expect(generations[0].properties).toMatchObject({
          $ai_model: 'gpt-4o',
          $ai_provider: 'openai',
          $ai_input_tokens: 10,
          $ai_output_tokens: 5,
          $ai_parent_id: 'step-0',
          $ai_input: systemAndUser,
          $ai_output_choices: [{ role: 'assistant', content: [{ type: 'text', text: 'answer 0' }] }],
        });
      });

      it('should give each call the conversation it received, with full tool arguments and results', async () => {
        await exportGeneration([
          {
            offered: ['weather'],
            toolCalls: [
              { id: 'call-1', name: 'weather', args: { city: 'Paris' }, result: { tempC: 21 }, startedAfter: 0 },
            ],
          },
          {
            offered: ['weather'],
            toolCalls: [
              { id: 'call-2', name: 'weather', args: { city: 'Rome' }, result: { tempC: 25 }, startedAfter: 0 },
            ],
          },
          { offered: ['weather'], text: 'Paris is 21C, Rome is 25C.' },
        ]);

        const firstCallTurns = [
          {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call-1', function: { name: 'weather', arguments: { city: 'Paris' } } }],
          },
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'weather', output: { tempC: 21 } }],
          },
        ];
        const secondCallTurns = [
          {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call-2', function: { name: 'weather', arguments: { city: 'Rome' } } }],
          },
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'call-2', toolName: 'weather', output: { tempC: 25 } }],
          },
        ];
        expect(captured('$ai_generation').map(message => message.properties.$ai_input)).toEqual([
          systemAndUser,
          [...systemAndUser, ...firstCallTurns],
          [...systemAndUser, ...firstCallTurns, ...secondCallTurns],
        ]);
      });

      it.each(['with-step', 'without-step'] as const)(
        'should give a call made after a tool approval the tool call and result it received (%s)',
        async replayed => {
          await exportGeneration(
            [
              {
                offered: [],
                replayed,
                text: 'Checking.',
                toolCalls: [
                  { id: 'call-1', name: 'weather', args: { city: 'Paris' }, result: { tempC: 21 }, startedAfter: 0 },
                ],
              },
              { offered: ['weather'], text: 'Paris is 21C.' },
            ],
            { resumed: true },
          );

          const generations = captured('$ai_generation');
          expect(generations).toHaveLength(1);
          expect(generations[0].properties.$ai_input).toEqual([
            ...systemAndUser,
            {
              role: 'assistant',
              content: [
                // Only the step carries the text the model wrote before the tool call.
                ...(replayed === 'with-step' ? [{ type: 'text', text: 'Checking.' }] : []),
                { type: 'tool-call', id: 'call-1', function: { name: 'weather', arguments: { city: 'Paris' } } },
              ],
            },
            {
              role: 'tool',
              content: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'weather', output: { tempC: 21 } }],
            },
          ]);
        },
      );

      it.each(['with-step', 'without-step'] as const)(
        'should give the tool call and result once when an older package also exports the replayed inference (%s)',
        async replayed => {
          await exportGeneration(
            [
              {
                offered: ['weather'],
                replayed,
                replayedInference: true,
                toolCalls: [
                  { id: 'call-1', name: 'weather', args: { city: 'Paris' }, result: { tempC: 21 }, startedAfter: 0 },
                ],
              },
              { offered: ['weather'], text: 'Paris is 21C.' },
            ],
            { resumed: true },
          );

          expect(captured('$ai_generation').map(message => message.properties.$ai_input.length)).toEqual([2, 4]);
        },
      );

      it('should keep a response out of its own prompt when the span of the call is exported after its step', async () => {
        await exportGeneration([
          {
            offered: ['weather'],
            toolCalls: [
              { id: 'call-1', name: 'weather', args: { city: 'Paris' }, result: { tempC: 21 }, startedAfter: 0 },
            ],
            inferenceExportedLast: true,
          },
          { offered: ['weather'], text: 'Paris is 21C.', inferenceExportedLast: true },
        ]);

        expect(captured('$ai_generation').map(message => message.properties.$ai_input.length)).toEqual([2, 4]);
      });

      it('should order the results of parallel tool calls by when each tool started', async () => {
        await exportGeneration([
          {
            offered: ['weather'],
            toolCalls: [
              { id: 'paris', name: 'weather', args: { city: 'Paris' }, result: { tempC: 21 }, startedAfter: 20 },
              { id: 'rome', name: 'weather', args: { city: 'Rome' }, error: 'Rome is unavailable', startedAfter: 10 },
            ],
          },
          { offered: ['weather'], text: 'Paris is 21C.' },
        ]);

        const secondInput = captured('$ai_generation')[1].properties.$ai_input;
        expect(secondInput.slice(2)).toEqual([
          {
            role: 'assistant',
            content: [
              { type: 'tool-call', id: 'paris', function: { name: 'weather', arguments: { city: 'Paris' } } },
              { type: 'tool-call', id: 'rome', function: { name: 'weather', arguments: { city: 'Rome' } } },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'rome',
                toolName: 'weather',
                output: 'Rome is unavailable',
                isError: true,
              },
            ],
          },
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'paris', toolName: 'weather', output: { tempC: 21 } }],
          },
        ]);
      });

      it('should include the results of provider-executed tools, marking failures as errors', async () => {
        await exportGeneration([
          {
            offered: ['web_search'],
            toolCalls: [
              {
                id: 'search-ok',
                name: 'web_search',
                args: { query: 'Paris weather' },
                result: { results: ['21C'] },
                provider: { success: true },
                startedAfter: 0,
              },
              {
                id: 'search-failed',
                name: 'web_search',
                args: { query: 'Rome weather' },
                result: { error: 'rate limited' },
                provider: { success: false },
                startedAfter: 10,
              },
            ],
          },
          { offered: ['web_search'], text: 'Paris is 21C.' },
        ]);

        const secondInput = captured('$ai_generation')[1].properties.$ai_input;
        expect(secondInput.slice(3)).toEqual([
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'search-ok',
                toolName: 'web_search',
                output: { results: ['21C'] },
              },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'search-failed',
                toolName: 'web_search',
                output: { error: 'rate limited' },
                isError: true,
              },
            ],
          },
        ]);
      });

      it('should skip provider-executed tool spans that ended without a result', async () => {
        await exportGeneration([
          {
            offered: ['web_search'],
            toolCalls: [
              { id: 'search', name: 'web_search', args: { query: 'Paris weather' }, provider: {}, startedAfter: 0 },
            ],
          },
          { offered: ['web_search'], text: 'No results.' },
        ]);

        const secondInput = captured('$ai_generation')[1].properties.$ai_input;
        expect(secondInput.map((message: { role: string }) => message.role)).toEqual(['system', 'user', 'assistant']);
      });

      it('should export the wrapping MODEL_GENERATION as $ai_span that keeps the run usage', async () => {
        await exportGeneration([
          { offered: ['a'], text: 'answer 0' },
          { offered: ['hidden'], text: 'answer 1' },
        ]);

        const generationSpan = captured('$ai_span').find(message => message.properties.$ai_span_id === 'generation');
        expect(generationSpan).toBeDefined();
        // PostHog only adds up $ai_input_tokens / $ai_output_tokens on $ai_generation events.
        expect(generationSpan.properties.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
        expect(generationSpan.properties).not.toHaveProperty('$ai_input_tokens');
        expect(generationSpan.properties).not.toHaveProperty('$ai_generation_id');
      });

      it('should keep MODEL_GENERATION as $ai_generation with an older @mastra/observability', async () => {
        __setObservabilityFeaturesForTest(undefined);
        const legacy = createSpan({
          id: 'legacy-generation',
          traceId,
          parentSpanId: 'agent-run',
          type: SpanType.MODEL_GENERATION,
          attributes: { model: 'gpt-4o', provider: 'openai', usage },
        });
        await exportSpanLifecycle(exporter, legacy);

        expect(captured('$ai_generation').map(message => message.properties.$ai_generation_id)).toEqual([
          'legacy-generation',
        ]);
        expect(captured('$ai_generation')[0].properties).toMatchObject({ $ai_input_tokens: 10, $ai_output_tokens: 5 });
      });
    });

    it('should map MODEL_STEP to $ai_span (non-root)', async () => {
      // MODEL_STEP now goes through span properties path (not generation)
      // Use non-root span since root spans only send $ai_trace
      const step = createSpan({ type: SpanType.MODEL_STEP, parentSpanId: 'parent-1' });
      await exportSpanLifecycle(exporter, step);

      expect(mockCapture).toHaveBeenCalledWith(expect.objectContaining({ event: '$ai_span' }));
    });

    it('should map root spans to $ai_trace (not $ai_span or $ai_generation)', async () => {
      const rootSpan = createSpan({ type: SpanType.AGENT_RUN, isRootSpan: true });
      await exportSpanLifecycle(exporter, rootSpan);

      expect(mockCapture).toHaveBeenCalledWith(expect.objectContaining({ event: '$ai_trace' }));
    });

    it('should map MODEL_CHUNK to $ai_span with chunk attributes', async () => {
      // Use non-root span since root spans only send $ai_trace
      const chunk = createSpan({
        type: SpanType.MODEL_CHUNK,
        parentSpanId: 'parent-1',
        attributes: { chunkType: 'text', sequenceNumber: 5 },
      });
      await exportSpanLifecycle(exporter, chunk);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_span',
          properties: expect.objectContaining({
            chunk_type: 'text',
            chunk_sequence_number: 5,
          }),
        }),
      );
    });

    it('should map TOOL_CALL and other types to $ai_span', async () => {
      // Use non-root span since root spans only send $ai_trace
      const toolSpan = createSpan({ type: SpanType.TOOL_CALL, parentSpanId: 'parent-1' });
      await exportSpanLifecycle(exporter, toolSpan);

      expect(mockCapture).toHaveBeenCalledWith(expect.objectContaining({ event: '$ai_span' }));
    });
  });

  describe('LLM Generation Properties', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should extract model, provider, and tokens from attributes', async () => {
      // Use non-root span since root spans only send $ai_trace
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        attributes: {
          model: 'gpt-4o',
          provider: 'openai',
          usage: {
            inputTokens: 100,
            outputTokens: 200,
          },
        },
      });

      await exportSpanLifecycle(exporter, generation);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_model: 'gpt-4o',
            $ai_provider: 'openai',
            $ai_input_tokens: 100,
            $ai_output_tokens: 200,
          }),
        }),
      );
    });

    it('should format tool calls in output as PostHog-compatible content blocks', async () => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        attributes: {
          model: 'gpt-4o',
          provider: 'openai',
          usage: { inputTokens: 50, outputTokens: 80 },
        },
        input: [{ role: 'user', content: 'What is the weather in Paris?' }],
        output: {
          text: '',
          toolCalls: [
            { type: 'tool-call', toolCallId: 'call_abc', toolName: 'get_weather', args: { city: 'Paris' } },
            { type: 'tool-call', toolCallId: 'call_def', toolName: 'get_time', args: { timezone: 'CET' } },
          ],
        },
      });

      await exportSpanLifecycle(exporter, generation);

      const props = mockCapture.mock.calls[0][0].properties;
      expect(props.$ai_output_choices).toEqual([
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'call_abc', function: { name: 'get_weather', arguments: { city: 'Paris' } } },
            { type: 'tool-call', id: 'call_def', function: { name: 'get_time', arguments: { timezone: 'CET' } } },
          ],
        },
      ]);
    });

    it('should include both text and tool calls in output when present', async () => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        attributes: { model: 'gpt-4o', provider: 'openai' },
        output: {
          text: 'Let me check the weather for you.',
          toolCalls: [{ type: 'tool-call', toolCallId: 'call_123', toolName: 'get_weather', args: { city: 'Paris' } }],
        },
      });

      await exportSpanLifecycle(exporter, generation);

      const props = mockCapture.mock.calls[0][0].properties;
      expect(props.$ai_output_choices).toEqual([
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me check the weather for you.' },
            { type: 'tool-call', id: 'call_123', function: { name: 'get_weather', arguments: { city: 'Paris' } } },
          ],
        },
      ]);
    });

    it('should map tool definitions to $ai_tools in OpenAI format', async () => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        attributes: {
          model: 'gpt-4o',
          provider: 'openai',
          tools: [
            {
              type: 'function',
              name: 'get_weather',
              description: 'Get the weather for a city',
              parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
            { type: 'provider-defined', name: 'web_search', id: 'anthropic.web_search_20250305' },
          ],
        },
      });

      await exportSpanLifecycle(exporter, generation);

      const props = mockCapture.mock.calls[0][0].properties;
      expect(props.$ai_tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get the weather for a city',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        },
        { type: 'provider-defined', name: 'web_search', id: 'anthropic.web_search_20250305' },
      ]);
    });

    it.each([
      ['absent', { model: 'gpt-4o', provider: 'openai' }],
      ['empty', { model: 'gpt-4o', provider: 'openai', tools: [] }],
    ])('should not set $ai_tools when tool definitions are %s', async (_case, attributes) => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        attributes,
      });

      await exportSpanLifecycle(exporter, generation);

      const props = mockCapture.mock.calls[0][0].properties;
      expect(props).not.toHaveProperty('$ai_tools');
    });

    it('should handle minimal LLM attributes gracefully with defaults', async () => {
      // Use non-root span since root spans only send $ai_trace
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        attributes: { model: 'gpt-3.5-turbo' },
      });

      await exportSpanLifecycle(exporter, generation);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_model: 'gpt-3.5-turbo',
            $ai_provider: 'unknown-provider', // Updated expectation
          }),
        }),
      );

      const props = mockCapture.mock.calls[0][0].properties;
      expect(props).not.toHaveProperty('$ai_input_tokens');
    });
  });

  describe('Span Hierarchy', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should set $ai_parent_id for child spans', async () => {
      const parent = createSpan({
        id: 'parent',
        traceId: 't1',
        type: SpanType.AGENT_RUN,
      });
      const child = createSpan({
        id: 'child',
        traceId: 't1',
        parentSpanId: 'parent',
        type: SpanType.TOOL_CALL,
      });

      await exportSpanLifecycle(exporter, parent);
      await exportSpanLifecycle(exporter, child);

      // Child should have parent_id = trace_id when parent is a root span
      // (root spans create $ai_trace events, not $ai_span, so children reference trace_id)
      expect(mockCapture).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_parent_id: 't1', // trace_id because parent is root span
            $ai_trace_id: 't1',
          }),
        }),
      );
    });

    it('should omit $ai_parent_id for root spans', async () => {
      const root = createSpan({ parentSpanId: undefined });
      await exportSpanLifecycle(exporter, root);

      const props = mockCapture.mock.calls[0][0].properties;
      expect(props).not.toHaveProperty('$ai_parent_id');
    });
  });

  // --- Priority 2: Advanced Features ---
  describe('Privacy Mode', () => {
    it('should pass privacy mode config to SDK', async () => {
      exporter = new TestPosthogExporter({
        ...validConfig,
        enablePrivacyMode: true,
      });

      expect(mockPostHogConstructor).toHaveBeenCalledWith(
        'test-key',
        expect.objectContaining({
          privacyMode: true,
        }),
      );
    });

    it('should not apply privacy mode to non-generation spans', async () => {
      exporter = new TestPosthogExporter({
        ...validConfig,
        enablePrivacyMode: true,
      });

      const toolSpan = createSpan({
        type: SpanType.TOOL_CALL,
        input: { param: 'value' },
        output: { result: 'data' },
      });

      await exportSpanLifecycle(exporter, toolSpan);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_input_state: { param: 'value' },
            $ai_output_state: { result: 'data' },
          }),
        }),
      );
    });
  });

  describe('Error Handling', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should include error details in properties (non-root span)', async () => {
      // Use non-root span since root spans only send $ai_trace with different error format
      const errorSpan = createSpan({
        type: SpanType.TOOL_CALL,
        parentSpanId: 'parent-1',
        errorInfo: {
          message: 'Tool execution failed',
          id: 'TOOL_ERROR',
          category: 'EXECUTION',
        },
      });

      await exportSpanLifecycle(exporter, errorSpan);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_is_error: true,
            error_message: 'Tool execution failed',
            error_id: 'TOOL_ERROR',
            error_category: 'EXECUTION',
          }),
        }),
      );
    });

    it('should include error details in $ai_trace for root spans', async () => {
      const errorRootSpan = createSpan({
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
        errorInfo: {
          message: 'Agent failed',
          id: 'AGENT_ERROR',
          category: 'EXECUTION',
        },
      });

      await exportSpanLifecycle(exporter, errorRootSpan);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_trace',
          properties: expect.objectContaining({
            $ai_is_error: true,
            $ai_error: {
              message: 'Agent failed',
              id: 'AGENT_ERROR',
              category: 'EXECUTION',
            },
          }),
        }),
      );
    });

    it('should include input and output in $ai_trace for root spans', async () => {
      const rootSpanWithOutput = createSpan({
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
        input: [{ role: 'user', content: 'Hello' }],
        output: {
          text: 'Hello! How can I help you today?',
          object: null,
          files: [],
        },
      });

      await exportSpanLifecycle(exporter, rootSpanWithOutput);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_trace',
          properties: expect.objectContaining({
            $ai_input_state: [{ role: 'user', content: 'Hello' }],
            $ai_output_state: {
              text: 'Hello! How can I help you today?',
              object: null,
              files: [],
            },
          }),
        }),
      );
    });

    it('should handle capture errors gracefully', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockCapture
        .mockImplementationOnce(() => {
          throw new Error('Network error');
        })
        .mockImplementationOnce(() => {
          throw new Error('Network error');
        });

      const span = createSpan({ type: SpanType.GENERIC });

      await expect(exportSpanLifecycle(exporter, span)).resolves.not.toThrow();

      // Verify error was logged (format: "${exporterName}: exporter error")
      expect(consoleSpy).toHaveBeenCalled();
      expect(consoleSpy.mock.calls[0][0]).toContain('posthog: exporter error');

      consoleSpy.mockRestore();
    });
  });

  // --- Priority 3: Edge Cases ---
  describe('Event Span Handling', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should capture event spans immediately on start', async () => {
      const eventSpan = createSpan({
        id: 'event-1',
        type: SpanType.GENERIC,
        isEvent: true,
        output: { feedback: 'Great!' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: eventSpan,
      });

      expect(mockCapture).toHaveBeenCalledTimes(1);
      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_latency: 0,
          }),
        }),
      );
    });

    it('should not cache event spans', async () => {
      const eventSpan = createSpan({ isEvent: true });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: eventSpan,
      });

      // Trace data container exists (created during processing),
      // but the event span should not be cached within it
      const traceData = exporter._getTraceData(eventSpan.traceId);
      expect(traceData.hasSpan({ spanId: eventSpan.id })).toBe(false);
    });
  });

  describe('Message Formatting', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should format string input as user message array', async () => {
      // Use non-root span since root spans only send $ai_trace with $ai_input_state
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        input: 'Hello, world!',
      });

      await exportSpanLifecycle(exporter, generation);

      const capturedInput = mockCapture.mock.calls[0][0].properties.$ai_input;
      expect(capturedInput).toEqual([
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hello, world!' }],
        },
      ]);
    });

    it('should format string output as assistant message array', async () => {
      // Use non-root span since root spans only send $ai_trace with $ai_output_state
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        output: 'This is the response.',
      });

      await exportSpanLifecycle(exporter, generation);

      const capturedOutput = mockCapture.mock.calls[0][0].properties.$ai_output_choices;
      expect(capturedOutput).toEqual([
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'This is the response.' }],
        },
      ]);
    });

    it('should normalize message array with string content', async () => {
      // Use non-root span since root spans only send $ai_trace with $ai_input_state
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        input: [{ role: 'user', content: 'What is 2+2?' }],
      });

      await exportSpanLifecycle(exporter, generation);

      const capturedInput = mockCapture.mock.calls[0][0].properties.$ai_input;
      expect(capturedInput).toEqual([
        {
          role: 'user',
          content: [{ type: 'text', text: 'What is 2+2?' }],
        },
      ]);
    });

    it('should unwrap {messages: [...]} wrapper from generation input', async () => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        input: {
          messages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'user', content: 'What is the weather?' },
          ],
        },
      });

      await exportSpanLifecycle(exporter, generation);

      const capturedInput = mockCapture.mock.calls[0][0].properties.$ai_input;
      expect(capturedInput).toEqual([
        {
          role: 'system',
          content: [{ type: 'text', text: 'You are a helpful assistant.' }],
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'What is the weather?' }],
        },
      ]);
    });

    it('should extract text from generation output object without tool calls', async () => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        output: {
          text: 'The weather is sunny.',
          files: [],
          reasoning: [],
          reasoningText: '',
          sources: [],
          warnings: [],
        },
      });

      await exportSpanLifecycle(exporter, generation);

      const capturedOutput = mockCapture.mock.calls[0][0].properties.$ai_output_choices;
      expect(capturedOutput).toEqual([
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'The weather is sunny.' }],
        },
      ]);
    });

    it('should handle empty messages array without stringifying', async () => {
      const generation = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        input: { messages: [] },
      });

      await exportSpanLifecycle(exporter, generation);

      const capturedInput = mockCapture.mock.calls[0][0].properties.$ai_input;
      expect(capturedInput).toEqual([]);
    });
  });

  // --- Priority 4: Integration Scenarios ---
  describe('Out-of-Order Events', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should keep trace until last child ends when root ends first', async () => {
      const traceId = 't1';

      const root = createSpan({
        id: 'root',
        traceId,
        type: SpanType.AGENT_RUN,
      });
      const child = createSpan({
        id: 'child',
        traceId,
        parentSpanId: 'root',
        type: SpanType.TOOL_CALL,
      });

      // Start both
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: root,
      });
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: child,
      });

      // End root BEFORE child
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: root,
      });

      const traceData = exporter._getTraceData(traceId);
      expect(traceData.activeSpanCount()).toBe(1); // Still there

      // End child
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: child,
      });

      expect(traceData.activeSpanCount()).toBe(0); // Now cleaned up
    });
  });

  describe('Concurrent Traces', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should handle multiple traces concurrently without mixing data', async () => {
      const trace1 = createSpan({
        traceId: 'trace-1',
        metadata: { userId: 'user-1' },
      });
      const trace2 = createSpan({
        traceId: 'trace-2',
        metadata: { userId: 'user-2' },
      });

      const traceData1 = exporter._getTraceData('trace-1');
      const traceData2 = exporter._getTraceData('trace-2');

      await exportSpanLifecycle(exporter, trace1);
      await exportSpanLifecycle(exporter, trace2);

      expect(mockCapture).toHaveBeenNthCalledWith(1, expect.objectContaining({ distinctId: 'user-1' }));
      expect(mockCapture).toHaveBeenNthCalledWith(2, expect.objectContaining({ distinctId: 'user-2' }));

      expect(traceData1.activeSpanCount()).toBe(0); // Both cleaned up
      expect(traceData2.activeSpanCount()).toBe(0);
    });
  });

  // --- Tags Support Tests (Issue #10772) ---
  // Note: Tags are spread as individual boolean properties (e.g., { "tag-name": true })
  // rather than as an array under $ai_tags
  describe('Tags Support', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should include tags as individual boolean properties for root spans', async () => {
      const rootSpan = createSpan({
        id: 'root-span',
        traceId: 'trace-with-tags',
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
        tags: ['production', 'experiment-v2'],
      });

      await exportSpanLifecycle(exporter, rootSpan);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            production: true,
            'experiment-v2': true,
          }),
        }),
      );
    });

    it('should not include any tag properties when tags array is empty', async () => {
      const rootSpan = createSpan({
        id: 'root-span',
        traceId: 'trace-no-tags',
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
        tags: [],
      });

      await exportSpanLifecycle(exporter, rootSpan);

      // Just verify the call succeeds - no tag properties to check
      expect(mockCapture).toHaveBeenCalledTimes(1);
    });

    it('should not include any tag properties when tags is undefined', async () => {
      const rootSpan = createSpan({
        id: 'root-span',
        traceId: 'trace-undefined-tags',
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
      });

      await exportSpanLifecycle(exporter, rootSpan);

      // Just verify the call succeeds - no tag properties to check
      expect(mockCapture).toHaveBeenCalledTimes(1);
    });

    it('should include tags as boolean properties for root MODEL_GENERATION spans ($ai_trace)', async () => {
      // Root MODEL_GENERATION spans send $ai_trace (not $ai_generation)
      const rootGeneration = createSpan({
        id: 'root-gen',
        traceId: 'trace-gen-tags',
        type: SpanType.MODEL_GENERATION,
        isRootSpan: true,
        tags: ['llm-test', 'gpt-4'],
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      await exportSpanLifecycle(exporter, rootGeneration);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_trace',
          properties: expect.objectContaining({
            'llm-test': true,
            'gpt-4': true,
          }),
        }),
      );
    });

    it('should include tags and model properties for non-root MODEL_GENERATION spans', async () => {
      // Non-root MODEL_GENERATION spans send $ai_generation with tags (if somehow set)
      // Note: In practice, tags are only set on root spans
      const nonRootGeneration = createSpan({
        id: 'child-gen',
        traceId: 'trace-gen-tags',
        parentSpanId: 'parent-1',
        type: SpanType.MODEL_GENERATION,
        isRootSpan: false,
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      await exportSpanLifecycle(exporter, nonRootGeneration);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_generation',
          properties: expect.objectContaining({
            $ai_model: 'gpt-4',
            $ai_provider: 'openai',
          }),
        }),
      );
    });

    it('should include tags as boolean properties in event spans for root spans', async () => {
      const eventSpan = createSpan({
        id: 'event-with-tags',
        traceId: 'trace-event-tags',
        type: SpanType.GENERIC,
        isEvent: true,
        isRootSpan: true,
        tags: ['user-feedback', 'positive'],
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: eventSpan,
      });

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            'user-feedback': true,
            positive: true,
          }),
        }),
      );
    });

    it('should include tags as boolean properties for root WORKFLOW_RUN spans', async () => {
      const workflowSpan = createSpan({
        id: 'workflow-with-tags',
        traceId: 'trace-workflow-tags',
        type: SpanType.WORKFLOW_RUN,
        isRootSpan: true,
        tags: ['batch-processing', 'priority-high'],
        attributes: { workflowId: 'wf-123' },
      });

      await exportSpanLifecycle(exporter, workflowSpan);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            'batch-processing': true,
            'priority-high': true,
          }),
        }),
      );
    });

    it('should not include tags for child spans (only root spans get tags)', async () => {
      const rootSpan = createSpan({
        id: 'root-span',
        traceId: 'trace-parent-child',
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
        tags: ['root-tag'],
      });

      // Start and end root span
      await exportSpanLifecycle(exporter, rootSpan);

      // Clear mock to check child span call
      mockCapture.mockClear();

      // Create child span - even if tags are accidentally set, they should not appear
      const childSpan = createSpan({
        id: 'child-span',
        traceId: 'trace-parent-child',
        parentSpanId: 'root-span',
        type: SpanType.TOOL_CALL,
        isRootSpan: false,
        tags: ['should-not-appear'],
        attributes: { toolId: 'calculator' },
      });

      await exportSpanLifecycle(exporter, childSpan);

      // Child span should be captured but without tag properties
      expect(mockCapture).toHaveBeenCalledTimes(1);
      const props = mockCapture.mock.calls[0][0].properties;
      expect(props).not.toHaveProperty('should-not-appear');
    });
  });

  describe('Group Analytics', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should mirror metadata.$groups to top-level groups on child spans', async () => {
      const child = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        metadata: { $groups: { publication: 'publication-1' } },
      });

      await exportSpanLifecycle(exporter, child);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_generation',
          groups: { publication: 'publication-1' },
          properties: expect.objectContaining({ $groups: { publication: 'publication-1' } }),
        }),
      );
    });

    it('should mirror metadata.$groups to top-level groups on root spans ($ai_trace)', async () => {
      const root = createSpan({
        type: SpanType.AGENT_RUN,
        isRootSpan: true,
        metadata: { $groups: { publication: 'publication-1' } },
      });

      await exportSpanLifecycle(exporter, root);

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: '$ai_trace',
          groups: { publication: 'publication-1' },
        }),
      );
    });

    it('should mirror metadata.$groups to top-level groups on event spans', async () => {
      const eventSpan = createSpan({
        isEvent: true,
        metadata: { $groups: { publication: 'publication-1' } },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: eventSpan,
      });

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          groups: { publication: 'publication-1' },
        }),
      );
    });

    it('should not set top-level groups when metadata.$groups is absent', async () => {
      const child = createSpan({
        type: SpanType.MODEL_GENERATION,
        parentSpanId: 'parent-1',
        metadata: { userId: 'user-1' },
      });

      await exportSpanLifecycle(exporter, child);

      expect(mockCapture.mock.calls[0][0]).not.toHaveProperty('groups');
    });
  });

  describe('Feedback Events', () => {
    beforeEach(() => {
      exporter = new TestPosthogExporter(validConfig);
    });

    it('should emit $ai_feedback with full property mapping', async () => {
      await exporter.onFeedbackEvent(
        createFeedbackEvent({
          traceId: 'trace-1',
          spanId: 'span-1',
          comment: 'wrong answer',
          feedbackSource: 'user',
          feedbackUserId: 'user-1',
          sourceId: 'message-1',
          metadata: { userId: 'meta-user', sessionId: 'session-1', environment: 'prod' },
        }),
      );

      expect(mockCapture).toHaveBeenCalledWith({
        distinctId: 'user-1',
        event: '$ai_feedback',
        properties: {
          $ai_trace_id: 'trace-1',
          $ai_feedback_text: 'wrong answer',
          feedback_id: 'feedback-1',
          feedback_type: 'thumbs',
          feedback_value: 'down',
          feedback_source: 'user',
          span_id: 'span-1',
          source_id: 'message-1',
          $ai_session_id: 'session-1',
          environment: 'prod',
        },
        timestamp: expect.any(Date),
      });
    });

    it('should fall back to the stringified value when comment is absent', async () => {
      await exporter.onFeedbackEvent(createFeedbackEvent({ feedbackType: 'rating', value: 4 }));

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({ $ai_feedback_text: '4', feedback_value: 4 }),
        }),
      );
    });

    it('should drop feedback with no traceId', async () => {
      await exporter.onFeedbackEvent(createFeedbackEvent({ traceId: undefined }));

      expect(mockCapture).not.toHaveBeenCalled();
    });

    it('should resolve distinctId with feedbackUserId > userId > metadata.userId > defaultDistinctId > anonymous', async () => {
      await exporter.onFeedbackEvent(
        createFeedbackEvent({ feedbackUserId: 'primary', userId: 'legacy', metadata: { userId: 'meta' } }),
      );
      expect(mockCapture).toHaveBeenLastCalledWith(expect.objectContaining({ distinctId: 'primary' }));

      await exporter.onFeedbackEvent(createFeedbackEvent({ userId: 'legacy', metadata: { userId: 'meta' } }));
      expect(mockCapture).toHaveBeenLastCalledWith(expect.objectContaining({ distinctId: 'legacy' }));

      await exporter.onFeedbackEvent(createFeedbackEvent({ metadata: { userId: 'meta' } }));
      expect(mockCapture).toHaveBeenLastCalledWith(expect.objectContaining({ distinctId: 'meta' }));

      await exporter.onFeedbackEvent(
        createFeedbackEvent({ feedbackUserId: null, userId: 'legacy', metadata: { userId: 'meta' } }),
      );
      expect(mockCapture).toHaveBeenLastCalledWith(expect.objectContaining({ distinctId: 'anonymous' }));

      await exporter.onFeedbackEvent(createFeedbackEvent());
      expect(mockCapture).toHaveBeenLastCalledWith(expect.objectContaining({ distinctId: 'anonymous' }));
    });

    it('should use defaultDistinctId when feedback has no user', async () => {
      exporter = new TestPosthogExporter({ ...validConfig, defaultDistinctId: 'default-user' });

      await exporter.onFeedbackEvent(createFeedbackEvent());

      expect(mockCapture).toHaveBeenCalledWith(expect.objectContaining({ distinctId: 'default-user' }));
    });

    it('should not capture when the exporter is disabled', async () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      exporter = new TestPosthogExporter({ apiKey: '' });
      consoleSpy.mockRestore();

      await exporter.onFeedbackEvent(createFeedbackEvent());

      expect(mockCapture).not.toHaveBeenCalled();
    });

    it('should convert a serialized string timestamp to a Date', async () => {
      await exporter.onFeedbackEvent(createFeedbackEvent({ timestamp: '2026-07-22T10:00:00.000Z' as unknown as Date }));

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({ timestamp: new Date('2026-07-22T10:00:00.000Z') }),
      );
    });

    it('should mirror metadata.$groups to top-level groups', async () => {
      await exporter.onFeedbackEvent(createFeedbackEvent({ metadata: { $groups: { publication: 'publication-1' } } }));

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          groups: { publication: 'publication-1' },
          properties: expect.objectContaining({ $groups: { publication: 'publication-1' } }),
        }),
      );
    });

    it('should not let custom metadata overwrite natively mapped properties', async () => {
      await exporter.onFeedbackEvent(
        createFeedbackEvent({
          traceId: 'trace-1',
          metadata: { $ai_trace_id: 'spoofed-trace', feedback_type: 'spoofed-type', environment: 'prod' },
        }),
      );

      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            $ai_trace_id: 'trace-1',
            feedback_type: 'thumbs',
            environment: 'prod',
          }),
        }),
      );
    });

    it('should log instead of throwing when capture fails', async () => {
      const errorSpy = vi.spyOn(exporter['logger'], 'error');
      mockCapture.mockImplementationOnce(() => {
        throw new Error('capture failed');
      });

      await expect(exporter.onFeedbackEvent(createFeedbackEvent())).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        'PostHog exporter: failed to submit feedback',
        expect.objectContaining({ error: expect.any(Error), feedbackId: 'feedback-1' }),
      );
    });
  });
});

// --- Test Helper Functions ---

/**
 * Helper to create mock spans with defaults
 */
function createSpan(overrides: Partial<AnyExportedSpan> = {}): AnyExportedSpan {
  const startTime = new Date();
  const id = overrides.id || `span-${Math.random()}`;
  const traceId = overrides.traceId || `trace-${Math.random()}`;

  return {
    id,
    traceId,
    type: SpanType.GENERIC,
    name: 'test-span',
    startTime,
    endTime: new Date(startTime.getTime() + 1000),
    isRootSpan: overrides.parentSpanId === undefined,
    isEvent: false,
    attributes: {},
    metadata: {},
    ...overrides,
  };
}

/**
 * Helper to create feedback events with defaults
 */
function createFeedbackEvent(overrides: Partial<ExportedFeedback> = {}): FeedbackEvent {
  return {
    type: 'feedback',
    feedback: {
      feedbackId: 'feedback-1',
      timestamp: new Date(),
      traceId: 'trace-1',
      feedbackType: 'thumbs',
      value: 'down',
      ...overrides,
    },
  };
}

/**
 * Helper to export complete span lifecycle.
 * Simulates realistic span state at each lifecycle stage:
 * - SPAN_STARTED: has input but no output or endTime (not yet completed)
 * - SPAN_ENDED: has output and endTime but often no input (input was sent at start)
 */
async function exportSpanLifecycle(exporter: PosthogExporter, span: AnyExportedSpan): Promise<void> {
  // SPAN_STARTED: exclude output and endTime (span hasn't completed yet)
  const { output: _output, endTime: _endTime, ...startSpan } = span;
  await exporter.exportTracingEvent({
    type: TracingEventType.SPAN_STARTED,
    exportedSpan: startSpan as AnyExportedSpan,
  });

  // SPAN_ENDED: exclude input (was sent at start, not duplicated on end)
  const { input: _input, ...endSpan } = span;
  await exporter.exportTracingEvent({
    type: TracingEventType.SPAN_ENDED,
    exportedSpan: endSpan as AnyExportedSpan,
  });
}
