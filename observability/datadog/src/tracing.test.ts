/**
 * Tests for Datadog LLM Observability Exporter
 *
 * Uses mock dd-trace to test the exporter without connecting to Datadog.
 */

/// <reference types="node" />

import type { TracingEvent, AnyExportedSpan } from '@mastra/core/observability';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { __setObservabilityFeaturesForTest } from './features';

// Use vi.hoisted to define mocks before they're used in vi.mock
const {
  mockAnnotate,
  mockTrace,
  mockFlush,
  mockDisable,
  mockEnable,
  mockInit,
  mockSubmitEvaluation,
  mockScopeActivate,
  mockScopeActive,
  traceParents,
  capturedSpans,
} = vi.hoisted(() => {
  let currentScopeSpan: any = undefined;
  let currentLlmObsSpan: any = undefined;
  const parents: any[] = [];
  const spans: any[] = [];

  const activate = vi.fn((span: any, fn: () => void) => {
    const previous = currentScopeSpan;
    currentScopeSpan = span;
    try {
      return fn();
    } finally {
      currentScopeSpan = previous;
    }
  });

  const active = vi.fn(() => currentScopeSpan);

  return {
    traceParents: parents,
    capturedSpans: spans,
    mockAnnotate: vi.fn(),
    // Simulate dd-trace behavior: LLMObs derives a span's parent ONLY from an
    // enclosing llmobs.trace() callback (its own storage). tracer.scope().activate()
    // affects the APM scope but does NOT link LLMObs parents.
    mockTrace: vi.fn((options: any, fn: (span: any) => void) => {
      parents.push(currentLlmObsSpan);
      const ddSpan = {
        id: `mock-dd-span-${parents.length}`,
        options,
        setTag: vi.fn(),
        finish: vi.fn(),
      };
      spans.push(ddSpan);
      // The span is the LLMObs parent for nested llmobs.trace() calls only
      // for the duration of the callback
      const previous = currentLlmObsSpan;
      currentLlmObsSpan = ddSpan;
      try {
        return fn(ddSpan);
      } finally {
        currentLlmObsSpan = previous;
      }
    }),
    mockFlush: vi.fn().mockResolvedValue(undefined),
    mockDisable: vi.fn(),
    mockEnable: vi.fn(),
    mockInit: vi.fn(),
    mockSubmitEvaluation: vi.fn(),
    mockScopeActivate: activate,
    mockScopeActive: active,
  };
});

// Mock dd-trace before importing the exporter
vi.mock('dd-trace', () => {
  return {
    default: {
      init: mockInit,
      llmobs: {
        enable: mockEnable,
        disable: mockDisable,
        trace: mockTrace,
        annotate: mockAnnotate,
        flush: mockFlush,
        submitEvaluation: mockSubmitEvaluation,
        exportSpan: (span: any) => ({ traceId: 'dd-trace-id', spanId: span?.id || 'dd-span-id' }),
      },
      extract: (_format: string, carrier: { traceparent: string }) => ({ fromTraceparent: carrier.traceparent }),
      scope: () => ({
        activate: mockScopeActivate,
        active: mockScopeActive,
      }),
    },
  };
});

import { DatadogExporter } from './tracing';

/**
 * Creates a mock span with default values
 * Note: isRootSpan defaults to true so spans emit immediately in tests.
 * For parent-child hierarchy tests, set isRootSpan: false explicitly.
 */
function createMockSpan(overrides: Partial<AnyExportedSpan> = {}): AnyExportedSpan {
  return {
    id: 'span-1',
    traceId: 'trace-1',
    name: 'test-span',
    type: SpanType.GENERIC,
    startTime: new Date('2024-01-01T00:00:00Z'),
    endTime: new Date('2024-01-01T00:00:01Z'),
    isEvent: false,
    isRootSpan: true,
    ...overrides,
  } as AnyExportedSpan;
}

/**
 * Creates a tracing event
 */
function createTracingEvent(type: TracingEventType, span: AnyExportedSpan): TracingEvent {
  return { type, exportedSpan: span } as TracingEvent;
}

describe('DatadogExporter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    traceParents.length = 0;
    capturedSpans.length = 0;
    // Reset environment variables
    delete process.env.DD_API_KEY;
    delete process.env.DD_LLMOBS_ML_APP;
    delete process.env.DD_SITE;
    delete process.env.DD_LLMOBS_AGENTLESS_ENABLED;
    // Default to the model-inference-span feature being available so each
    // test sees the current span hierarchy unless it opts into legacy.
    __setObservabilityFeaturesForTest(new Set(['model-inference-span']));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __setObservabilityFeaturesForTest(new Set(['model-inference-span']));
  });

  describe('configuration', () => {
    it('initializes with valid config', () => {
      const exporter = new DatadogExporter({
        mlApp: 'test-app',
        apiKey: 'test-key',
        agentless: true,
      });

      expect(mockEnable).toHaveBeenCalledWith(
        expect.objectContaining({
          mlApp: 'test-app',
          agentlessEnabled: true,
        }),
      );
      expect(exporter.name).toBe('datadog');
    });

    it('disables exporter when mlApp is missing', () => {
      new DatadogExporter({});
      // Exporter should be disabled - verify by checking that trace is not called on export
      expect(mockEnable).not.toHaveBeenCalled();
    });

    it('disables exporter when agentless mode lacks apiKey', () => {
      new DatadogExporter({
        mlApp: 'test-app',
        agentless: true,
        // apiKey not provided
      });
      // Exporter should be disabled
      expect(mockEnable).not.toHaveBeenCalled();
    });

    it('allows non-agentless mode without apiKey', () => {
      const exporter = new DatadogExporter({
        mlApp: 'test-app',
        agentless: false,
      });

      // Exporter should not be disabled
      expect(exporter['isDisabled']).toBe(false);
      expect(exporter.name).toBe('datadog');
    });

    it('reads configuration from environment variables', () => {
      process.env.DD_LLMOBS_ML_APP = 'env-app';
      process.env.DD_API_KEY = 'env-key';
      process.env.DD_LLMOBS_AGENTLESS_ENABLED = 'true';

      const exporter = new DatadogExporter({});

      // Exporter should not be disabled when env vars are set
      expect(exporter['isDisabled']).toBe(false);
    });

    it('prefers config values over environment variables', () => {
      process.env.DD_LLMOBS_ML_APP = 'env-app';

      const exporter = new DatadogExporter({
        mlApp: 'config-app',
        agentless: false,
      });

      // Exporter should not be disabled
      expect(exporter['isDisabled']).toBe(false);
      // Config value is stored in exporter.config
      expect(exporter['config'].mlApp).toBe('config-app');
    });
  });

  describe('span type mapping', () => {
    describe('with model-inference-span feature (current hierarchy)', () => {
      it.each([
        [SpanType.AGENT_RUN, 'agent'],
        [SpanType.MODEL_GENERATION, 'workflow'],
        // MODEL_STEP wraps processors + inference + tool work, so it's a workflow.
        [SpanType.MODEL_STEP, 'workflow'],
        // MODEL_INFERENCE is the actual provider call — the LLM-kind span.
        [SpanType.MODEL_INFERENCE, 'llm'],
        [SpanType.MODEL_CHUNK, 'task'],
        [SpanType.TOOL_CALL, 'tool'],
        [SpanType.MCP_TOOL_CALL, 'tool'],
        [SpanType.WORKFLOW_RUN, 'workflow'],
        [SpanType.WORKFLOW_STEP, 'task'],
        [SpanType.WORKFLOW_CONDITIONAL, 'task'],
        [SpanType.WORKFLOW_CONDITIONAL_EVAL, 'task'],
        [SpanType.WORKFLOW_PARALLEL, 'task'],
        [SpanType.WORKFLOW_LOOP, 'task'],
        [SpanType.WORKFLOW_SLEEP, 'task'],
        [SpanType.WORKFLOW_WAIT_EVENT, 'task'],
        [SpanType.PROCESSOR_RUN, 'task'],
        [SpanType.GENERIC, 'task'],
      ])('maps %s to %s kind', async (spanType, expectedKind) => {
        const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
        const span = createMockSpan({ type: spanType });

        await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

        expect(mockTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: expectedKind }), expect.any(Function));
      });
    });

    describe('legacy hierarchy (older paired @mastra/observability)', () => {
      beforeEach(() => {
        __setObservabilityFeaturesForTest(undefined);
      });

      it('maps MODEL_STEP to llm (the legacy LLM-kind span)', async () => {
        const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
        const span = createMockSpan({ type: SpanType.MODEL_STEP });

        await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

        expect(mockTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: 'llm' }), expect.any(Function));
      });

      it('does not map MODEL_INFERENCE specially (falls through to task)', async () => {
        const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
        const span = createMockSpan({ type: SpanType.MODEL_INFERENCE });

        await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

        expect(mockTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.any(Function));
      });
    });
  });

  describe('error handling', () => {
    it('includes error tags and error message in metadata for error spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        errorInfo: {
          message: 'Something went wrong',
          id: 'err-123',
          category: 'validation',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: expect.objectContaining({
            'error.message': 'Something went wrong',
          }),
          tags: expect.objectContaining({
            error: true,
            'error.id': 'err-123',
            'error.category': 'validation',
          }),
        }),
      );
    });

    it('handles spans without errors', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({ metadata: { key: 'value' } });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: { key: 'value' },
        }),
      );
    });

    it('sets native Datadog error tags on ddSpan for error spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        errorInfo: {
          message: 'Something went wrong',
          name: 'ValidationError',
          stack: 'ValidationError: Something went wrong\n    at test.ts:1:1',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // Verify all native Datadog error tags are set for Error Tracking UI
      expect(capturedSpans[0].setTag).toHaveBeenCalledWith('error', true);
      expect(capturedSpans[0].setTag).toHaveBeenCalledWith('error.message', 'Something went wrong');
      expect(capturedSpans[0].setTag).toHaveBeenCalledWith('error.type', 'ValidationError');
      expect(capturedSpans[0].setTag).toHaveBeenCalledWith(
        'error.stack',
        'ValidationError: Something went wrong\n    at test.ts:1:1',
      );
    });

    it('uses category as error.type fallback when name is not present', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        errorInfo: {
          message: 'Something went wrong',
          category: 'runtime',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(capturedSpans[0].setTag).toHaveBeenCalledWith('error.type', 'runtime');
      expect(capturedSpans[0].setTag).not.toHaveBeenCalledWith('error.stack', expect.anything());
    });

    it('uses "Error" as error.type fallback when neither name nor category is present', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        errorInfo: {
          message: 'Something went wrong',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(capturedSpans[0].setTag).toHaveBeenCalledWith('error.type', 'Error');
      expect(capturedSpans[0].setTag).not.toHaveBeenCalledWith('error.stack', expect.anything());
    });

    it('does not set native error status for non-error spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan();

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // Verify setTag was NOT called
      expect(capturedSpans[0].setTag).not.toHaveBeenCalled();
    });
  });

  describe('span tags', () => {
    it('converts span.tags string array to object format', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        tags: ['production', 'experiment-v2', 'instance_name:career-scout-api'],
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tags: {
            production: true,
            'experiment-v2': true,
            instance_name: 'career-scout-api',
          },
        }),
      );
    });

    it('merges span.tags with error tags when both present, error message in metadata', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        tags: ['production', 'critical'],
        errorInfo: {
          message: 'Something failed',
          category: 'runtime',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: expect.objectContaining({
            'error.message': 'Something failed',
          }),
          tags: {
            production: true,
            critical: true,
            error: true,
            'error.category': 'runtime',
          },
        }),
      );
    });

    it('does not include tags in annotations when span.tags is empty', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        tags: [],
        input: 'test input', // Include input so annotations are not empty
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // mockAnnotate should be called, but without tags
      expect(mockAnnotate).toHaveBeenCalled();
      const annotateCall = mockAnnotate.mock.calls[0][1];
      expect(annotateCall).not.toHaveProperty('tags');
    });

    it('does not include tags in annotations when span.tags is undefined', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        // tags not specified
        input: 'test input', // Include input so annotations are not empty
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // mockAnnotate should be called, but without tags
      expect(mockAnnotate).toHaveBeenCalled();
      const annotateCall = mockAnnotate.mock.calls[0][1];
      expect(annotateCall).not.toHaveProperty('tags');
    });
  });

  describe('event lifecycle', () => {
    it('captures trace context on span_started for root spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        isRootSpan: true,
        metadata: { userId: 'user-1', sessionId: 'session-1' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));

      // No trace call on span_started
      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('ignores span_updated events (completion-only pattern)', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan();

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_UPDATED, span));

      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('emits complete span on span_ended', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({ name: 'test-operation' });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockTrace).toHaveBeenCalledWith(expect.objectContaining({ name: 'test-operation' }), expect.any(Function));
    });

    it('uses trace context for user/session on span_ended', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({
        id: 'root',
        isRootSpan: true,
        traceId: 'trace-123',
        metadata: { userId: 'user-1', sessionId: 'session-1' },
      });
      const childSpan = createMockSpan({
        id: 'child',
        traceId: 'trace-123',
        isRootSpan: false,
        parentSpanId: 'root',
      });

      // First capture context from root
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      // Buffer child span (waiting for tree emission)
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, childSpan));
      // End root to trigger tree emission
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      // Both spans should be emitted with inherited user/session context
      expect(mockTrace).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          sessionId: 'session-1',
        }),
        expect.any(Function),
      );
    });
  });

  describe('event spans', () => {
    it('buffers event spans on span_started like regular spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      // Event span without parent should emit immediately (like root span)
      const eventSpan = createMockSpan({ isEvent: true, isRootSpan: true });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, eventSpan));

      expect(mockTrace).toHaveBeenCalledTimes(1);
    });

    it('ignores event spans on span_updated', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const eventSpan = createMockSpan({ isEvent: true });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_UPDATED, eventSpan));

      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('ignores event spans on span_ended', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const eventSpan = createMockSpan({ isEvent: true });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, eventSpan));

      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('emits event spans with zero duration when endTime not set', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const startTime = new Date('2024-01-01T00:00:00Z');
      const eventSpan = createMockSpan({
        isEvent: true,
        isRootSpan: true, // Root event spans emit immediately
        startTime,
        endTime: undefined,
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, eventSpan));

      expect(mockTrace).toHaveBeenCalledWith(
        expect.objectContaining({
          startTime,
        }),
        expect.any(Function),
      );

      // endTime is set via ddSpan.finish() instead of trace options
      const ddSpan = capturedSpans[0];
      expect(ddSpan.finish).toHaveBeenCalledWith(startTime.getTime());
    });

    it('buffers event spans until parent exists and emits with parent context', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const parentSpan = createMockSpan({
        id: 'parent',
        traceId: 'trace-event-parent',
        isRootSpan: true,
        type: SpanType.MODEL_STEP,
      });
      const eventSpan = createMockSpan({
        id: 'chunk-event',
        traceId: 'trace-event-parent',
        isEvent: true,
        isRootSpan: false,
        parentSpanId: 'parent',
        type: SpanType.MODEL_CHUNK,
      });

      // Event span arrives before parent ends - should be buffered
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, eventSpan));
      expect(mockTrace).toHaveBeenCalledTimes(0);

      // Parent ends - both should emit with correct hierarchy
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, parentSpan));
      expect(mockTrace).toHaveBeenCalledTimes(2);

      // First trace call is parent (no parent context)
      expect(traceParents[0]).toBeUndefined();
      // Second trace call is event (with parent context)
      expect(traceParents[1]).toEqual(expect.objectContaining({ id: 'mock-dd-span-1' }));
    });
  });

  describe('parent-child hierarchy', () => {
    it('emits child spans under the parent scope when parent ends first', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({ id: 'root', traceId: 'trace-parent', isRootSpan: true });
      const childSpan = createMockSpan({
        id: 'child',
        traceId: 'trace-parent',
        isRootSpan: false,
        parentSpanId: 'root',
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, childSpan));

      expect(mockTrace).toHaveBeenCalledTimes(2);
      expect(traceParents[0]).toBeUndefined();
      // LLMObs cannot re-parent onto the already-emitted root, but APM trace
      // continuity is established by activating the buffered root context
      expect(mockScopeActivate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'mock-dd-span-1' }),
        expect.any(Function),
      );
    });

    it('buffers child spans until the parent context exists', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({ id: 'root', traceId: 'trace-buffer', isRootSpan: true });
      const childSpan = createMockSpan({
        id: 'child',
        traceId: 'trace-buffer',
        isRootSpan: false,
        parentSpanId: 'root',
      });

      // Child ends before parent
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, childSpan));
      expect(mockTrace).toHaveBeenCalledTimes(0);

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      expect(mockTrace).toHaveBeenCalledTimes(2);
      expect(traceParents[0]).toBeUndefined();
      expect(traceParents[1]).toEqual(expect.objectContaining({ id: 'mock-dd-span-1' }));
    });

    it('keeps a span rebuilt in the process that started it in the tree of its root', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const agentRun = createMockSpan({ id: 'aaaaaaaaaaaaaaaa', traceId: 'trace-durable', type: SpanType.AGENT_RUN });
      const model = createMockSpan({
        id: 'bbbbbbbbbbbbbbbb',
        traceId: 'trace-durable',
        isRootSpan: false,
        parentSpanId: agentRun.id,
        type: SpanType.MODEL_GENERATION,
      });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, agentRun));
      // A durable agent rebuilds its own open span between steps.
      exporter.onSpanRebuilt(agentRun);

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, model));
      expect(mockTrace).not.toHaveBeenCalled();

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, agentRun));
      expect(mockTrace).toHaveBeenCalledTimes(2);
      expect(traceParents[1]).toBe(capturedSpans[0]);
    });

    it('emits a late-arriving span chain as a nested sub-tree (#19203)', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      const rootSpan = createMockSpan({
        id: 'agent-run',
        traceId: 'trace-title',
        isRootSpan: true,
        name: "agent run: 'title-agent'",
        type: SpanType.AGENT_RUN,
      });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));
      expect(mockTrace).toHaveBeenCalledTimes(1);

      // Fire-and-forget work (e.g. Memory.generateTitle) starts after the root
      // ended and its spans end leaf-first: chunk-level spans close before the
      // MODEL_GENERATION span that owns the chain.
      const titleLlm = createMockSpan({
        id: 'title-llm',
        traceId: 'trace-title',
        isRootSpan: false,
        parentSpanId: 'agent-run',
        name: "llm: 'mock-model'",
        type: SpanType.MODEL_GENERATION,
      });
      const titleStep = createMockSpan({
        id: 'title-step',
        traceId: 'trace-title',
        isRootSpan: false,
        parentSpanId: 'title-llm',
        name: 'step: 0',
        type: SpanType.MODEL_STEP,
      });
      const titleInference = createMockSpan({
        id: 'title-inference',
        traceId: 'trace-title',
        isRootSpan: false,
        parentSpanId: 'title-step',
        name: 'inference: 0',
        type: SpanType.MODEL_INFERENCE,
      });

      for (const span of [titleLlm, titleStep, titleInference]) {
        await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      }

      // Leaf-first end order: the chain stays buffered until its local root ends
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, titleInference));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, titleStep));
      expect(mockTrace).toHaveBeenCalledTimes(1);

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, titleLlm));
      expect(mockTrace).toHaveBeenCalledTimes(4);

      // The chain root cannot be re-parented onto the already-emitted agent root
      // (LLMObs limitation), but its descendants must nest beneath it instead of
      // flattening into disconnected root spans.
      expect(traceParents[1]).toBeUndefined();
      expect(traceParents[2]).toBe(capturedSpans[1]); // step: 0 under llm
      expect(traceParents[3]).toBe(capturedSpans[2]); // inference: 0 under step: 0

      // APM trace continuity is still established via the buffered root context
      expect(mockScopeActivate).toHaveBeenCalledWith(capturedSpans[0], expect.any(Function));
    });
  });

  describe('out-of-order events', () => {
    it('keeps trace context until last child ends when root ends first', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({
        id: 'root',
        traceId: 'trace-ooo',
        isRootSpan: true,
        metadata: { userId: 'user-ooo', sessionId: 'session-ooo' },
      });
      const childSpan = createMockSpan({
        id: 'child',
        traceId: 'trace-ooo',
        isRootSpan: false,
        parentSpanId: 'root',
      });

      // Start both spans to capture trace context
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, childSpan));

      // End root BEFORE child (out-of-order)
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));
      expect(mockTrace).toHaveBeenCalledTimes(1); // Root emitted

      // End child - should still have access to trace context
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, childSpan));
      expect(mockTrace).toHaveBeenCalledTimes(2); // Both emitted

      // Verify child inherited user/session from trace context
      expect(mockTrace).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          userId: 'user-ooo',
          sessionId: 'session-ooo',
        }),
        expect.any(Function),
      );
    });

    it('handles span updates after parent has ended', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({
        id: 'root',
        traceId: 'trace-update',
        isRootSpan: true,
      });
      const childSpan = createMockSpan({
        id: 'child',
        traceId: 'trace-update',
        isRootSpan: false,
        parentSpanId: 'root',
      });

      // Start both, end root
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, childSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      // Update child after root ended (should be ignored per completion-only pattern)
      const updatedChild = { ...childSpan, output: 'updated output' };
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_UPDATED, updatedChild));

      // Should not throw, update is silently ignored
      expect(mockTrace).toHaveBeenCalledTimes(1); // Only root emitted so far

      // End child normally
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, childSpan));
      expect(mockTrace).toHaveBeenCalledTimes(2);
    });
  });

  describe('concurrent traces', () => {
    it('handles multiple traces concurrently without mixing data', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      const trace1Span = createMockSpan({
        id: 'span-t1',
        traceId: 'trace-1',
        isRootSpan: true,
        metadata: { userId: 'user-1', sessionId: 'session-1' },
      });
      const trace2Span = createMockSpan({
        id: 'span-t2',
        traceId: 'trace-2',
        isRootSpan: true,
        metadata: { userId: 'user-2', sessionId: 'session-2' },
      });

      // Start both traces
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, trace1Span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, trace2Span));

      // End in reverse order
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace2Span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace1Span));

      expect(mockTrace).toHaveBeenCalledTimes(2);

      // Verify trace 2 was emitted first with correct user/session
      expect(mockTrace).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          userId: 'user-2',
          sessionId: 'session-2',
        }),
        expect.any(Function),
      );

      // Verify trace 1 was emitted second with correct user/session
      expect(mockTrace).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          userId: 'user-1',
          sessionId: 'session-1',
        }),
        expect.any(Function),
      );
    });

    it('maintains separate buffers for concurrent traces with child spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      // Two concurrent traces, each with parent and child
      const trace1Root = createMockSpan({
        id: 'root-1',
        traceId: 'trace-1',
        isRootSpan: true,
        metadata: { userId: 'user-1' },
      });
      const trace1Child = createMockSpan({
        id: 'child-1',
        traceId: 'trace-1',
        isRootSpan: false,
        parentSpanId: 'root-1',
      });
      const trace2Root = createMockSpan({
        id: 'root-2',
        traceId: 'trace-2',
        isRootSpan: true,
        metadata: { userId: 'user-2' },
      });
      const trace2Child = createMockSpan({
        id: 'child-2',
        traceId: 'trace-2',
        isRootSpan: false,
        parentSpanId: 'root-2',
      });

      // Start all spans
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, trace1Root));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, trace2Root));

      // End children before parents (buffered)
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace1Child));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace2Child));
      expect(mockTrace).toHaveBeenCalledTimes(0); // Both buffered

      // End trace 2 root - should emit trace 2 spans only
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace2Root));
      expect(mockTrace).toHaveBeenCalledTimes(2); // trace2 root + child

      // Verify trace 2 spans have correct user
      expect(mockTrace).toHaveBeenNthCalledWith(1, expect.objectContaining({ userId: 'user-2' }), expect.any(Function));
      expect(mockTrace).toHaveBeenNthCalledWith(2, expect.objectContaining({ userId: 'user-2' }), expect.any(Function));

      // End trace 1 root - should emit trace 1 spans only
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace1Root));
      expect(mockTrace).toHaveBeenCalledTimes(4); // All 4 spans emitted

      // Verify trace 1 spans have correct user (calls 3 and 4)
      expect(mockTrace).toHaveBeenNthCalledWith(3, expect.objectContaining({ userId: 'user-1' }), expect.any(Function));
      expect(mockTrace).toHaveBeenNthCalledWith(4, expect.objectContaining({ userId: 'user-1' }), expect.any(Function));
    });

    it('isolates parent-child relationships across concurrent traces', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      // Two traces with same span structure but different IDs
      const trace1Root = createMockSpan({
        id: 'root',
        traceId: 'trace-1',
        isRootSpan: true,
        name: 'trace1-root',
      });
      const trace1Child = createMockSpan({
        id: 'child',
        traceId: 'trace-1',
        isRootSpan: false,
        parentSpanId: 'root',
        name: 'trace1-child',
      });
      const trace2Root = createMockSpan({
        id: 'root', // Same ID as trace1, different trace
        traceId: 'trace-2',
        isRootSpan: true,
        name: 'trace2-root',
      });
      const trace2Child = createMockSpan({
        id: 'child', // Same ID as trace1, different trace
        traceId: 'trace-2',
        isRootSpan: false,
        parentSpanId: 'root',
        name: 'trace2-child',
      });

      // Interleaved execution
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace1Root));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace2Root));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace1Child));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace2Child));

      expect(mockTrace).toHaveBeenCalledTimes(4);

      // Verify spans are emitted with correct names (proving isolation)
      const emittedNames = mockTrace.mock.calls.map((call: any) => call[0].name);
      expect(emittedNames).toContain('trace1-root');
      expect(emittedNames).toContain('trace1-child');
      expect(emittedNames).toContain('trace2-root');
      expect(emittedNames).toContain('trace2-child');

      // Verify each late child was emitted under its own trace's root context
      // (APM continuity via scope activation; LLMObs cannot re-parent onto
      // already-emitted spans)
      expect(traceParents[0]).toBeUndefined(); // trace1-root has no parent
      expect(traceParents[1]).toBeUndefined(); // trace2-root has no parent
      expect(mockScopeActivate).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ id: 'mock-dd-span-1' }), // trace1-child under trace1-root
        expect.any(Function),
      );
      expect(mockScopeActivate).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ id: 'mock-dd-span-2' }), // trace2-child under trace2-root
        expect.any(Function),
      );
    });
  });

  describe('trace state cleanup', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('schedules cleanup timer after root ends and buffer empties', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({
        id: 'root',
        traceId: 'trace-cleanup',
        isRootSpan: true,
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      // Verify traceState exists before cleanup
      expect((exporter as any).traceState.has('trace-cleanup')).toBe(true);

      // Advance timer by 60 seconds (cleanup delay)
      await vi.advanceTimersByTimeAsync(60_000);

      // Verify traceState is cleaned up
      expect((exporter as any).traceState.has('trace-cleanup')).toBe(false);
      expect((exporter as any).traceContext.has('trace-cleanup')).toBe(false);
    });

    it('clears traceContext on cleanup', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const rootSpan = createMockSpan({
        id: 'root',
        traceId: 'trace-ctx-cleanup',
        isRootSpan: true,
        metadata: { userId: 'test-user' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));

      // Verify context was captured
      expect((exporter as any).traceContext.has('trace-ctx-cleanup')).toBe(true);
      expect((exporter as any).traceContext.get('trace-ctx-cleanup').userId).toBe('test-user');

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      // Advance timer
      await vi.advanceTimersByTimeAsync(60_000);

      // Both traceState and traceContext should be cleaned
      expect((exporter as any).traceContext.has('trace-ctx-cleanup')).toBe(false);
    });

    it('does not leak state between traces after cleanup', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      // First trace
      const trace1 = createMockSpan({
        id: 'root-1',
        traceId: 'trace-leak-1',
        isRootSpan: true,
        metadata: { userId: 'user-1' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, trace1));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace1));

      // Cleanup first trace
      await vi.advanceTimersByTimeAsync(60_000);

      // Second trace with same traceId (simulating trace ID reuse)
      const trace2 = createMockSpan({
        id: 'root-2',
        traceId: 'trace-leak-1', // Same traceId!
        isRootSpan: true,
        metadata: { userId: 'user-2' }, // Different user
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, trace2));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, trace2));

      // Verify second trace uses its own context, not leaked from first
      expect(mockTrace).toHaveBeenLastCalledWith(
        expect.objectContaining({ userId: 'user-2' }), // Should be user-2, not user-1
        expect.any(Function),
      );
    });

    it('cleans up traces without root span after max lifetime (30 minutes)', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const loggerSpy = vi.spyOn((exporter as any).logger, 'warn');

      // Create a non-root span (simulating a trace where root span never arrives)
      const orphanedSpan = createMockSpan({
        id: 'orphaned',
        traceId: 'trace-no-root',
        isRootSpan: false, // Not a root span
        parentSpanId: 'missing-parent', // Parent never arrives
      });

      // End the span - it will be buffered waiting for parent
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, orphanedSpan));

      // Verify state exists and span is buffered
      expect((exporter as any).traceState.has('trace-no-root')).toBe(true);
      expect((exporter as any).traceState.get('trace-no-root').buffer.size).toBe(1);

      // Advance time by 30 minutes (max lifetime)
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

      // Verify state was cleaned up
      expect((exporter as any).traceState.has('trace-no-root')).toBe(false);

      // Verify warning was logged
      expect(loggerSpy).toHaveBeenCalledWith(
        'Discarding trace due to max lifetime exceeded',
        expect.objectContaining({
          traceId: 'trace-no-root',
          bufferedSpans: 1,
        }),
      );
    });

    it('cancels max lifetime timer when normal cleanup runs', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 0 });

      const rootSpan = createMockSpan({
        id: 'root',
        traceId: 'trace-normal-cleanup',
        isRootSpan: true,
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      // Verify state exists with max lifetime timer
      const state = (exporter as any).traceState.get('trace-normal-cleanup');
      expect(state?.maxLifetimeTimer).toBeDefined();

      // Advance to normal cleanup (60 seconds)
      await vi.advanceTimersByTimeAsync(60_000);

      // State should be cleaned up by normal cleanup
      expect((exporter as any).traceState.has('trace-normal-cleanup')).toBe(false);

      // Advance to max lifetime - should not cause any issues since state is already gone
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

      // No errors should occur
      expect((exporter as any).traceState.has('trace-normal-cleanup')).toBe(false);
    });
  });

  describe('shutdown', () => {
    it('flushes and disables llmobs on shutdown', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 0 });

      await exporter.shutdown();

      expect(mockFlush).toHaveBeenCalled();
      expect(mockDisable).toHaveBeenCalled();
    });

    it('clears traceState on shutdown', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 0 });
      const span = createMockSpan({ traceId: 'trace-shutdown', isRootSpan: true });

      // Create some trace state
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      expect((exporter as any).traceContext.has('trace-shutdown')).toBe(true);

      await exporter.shutdown();

      // Both traceState and traceContext should be cleared
      expect((exporter as any).traceState.size).toBe(0);
      expect((exporter as any).traceContext.size).toBe(0);
    });

    it('cancels pending cleanup timers on shutdown', async () => {
      vi.useFakeTimers();
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({ traceId: 'trace-timer', isRootSpan: true });

      // Start and end span to trigger cleanup timer scheduling
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // Verify cleanup timer was scheduled
      const state = (exporter as any).traceState.get('trace-timer');
      expect(state?.cleanupTimer).toBeDefined();

      // Shutdown should cancel the timer (shutdown itself waits flushGraceMs for dd-trace's background send)
      const shuttingDown = exporter.shutdown();
      await vi.advanceTimersByTimeAsync(2000);
      await shuttingDown;

      // traceState should be cleared immediately, not waiting for timer
      expect((exporter as any).traceState.size).toBe(0);

      vi.useRealTimers();
    });

    it('logs warning when shutdown has pending buffered spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 0 });
      const loggerSpy = vi.spyOn((exporter as any).logger, 'warn');

      const parentSpan = createMockSpan({
        id: 'parent',
        traceId: 'trace-pending',
        isRootSpan: true,
      });
      const childSpan = createMockSpan({
        id: 'child',
        traceId: 'trace-pending',
        isRootSpan: false,
        parentSpanId: 'parent',
      });

      // Start parent, end child (child is buffered waiting for parent)
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, parentSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, childSpan));

      // Child should be buffered
      expect(mockTrace).toHaveBeenCalledTimes(0);

      // Shutdown with pending spans
      await exporter.shutdown();

      // Should warn about pending spans
      expect(loggerSpy).toHaveBeenCalledWith(
        'Shutdown with pending spans',
        expect.objectContaining({
          traceId: 'trace-pending',
          pendingCount: 1,
        }),
      );
    });
  });

  describe('flush grace wait', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function settled(promise: Promise<void>): Promise<boolean> {
      let done = false;
      void promise.then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      return done;
    }

    it('waits the grace period after spans were handed to dd-trace', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({ traceId: 'trace-grace', isRootSpan: true });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));
      expect(mockTrace).toHaveBeenCalled();

      const flushing = exporter.flush();
      expect(mockFlush).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1999);
      expect(await settled(flushing)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(flushing)).toBe(true);
    });

    it('does not wait when nothing new was sent since the last flush', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({ traceId: 'trace-grace', isRootSpan: true });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const first = exporter.flush();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await settled(first)).toBe(true);

      expect(await settled(exporter.flush())).toBe(true);
    });

    it('honors flushGraceMs, including 0 to disable the wait', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 0 });
      const span = createMockSpan({ traceId: 'trace-grace', isRootSpan: true });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(await settled(exporter.flush())).toBe(true);
    });

    it('waits once during shutdown, before llmobs is disabled', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 500 });
      const span = createMockSpan({ traceId: 'trace-grace', isRootSpan: true });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const shuttingDown = exporter.shutdown();
      await vi.advanceTimersByTimeAsync(499);
      expect(await settled(shuttingDown)).toBe(false);
      expect(mockDisable).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(shuttingDown)).toBe(true);
      expect(mockDisable).toHaveBeenCalled();
    });

    it('makes an overlapping flush join the running grace wait instead of resolving early', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 500 });
      const span = createMockSpan({ traceId: 'trace-grace', isRootSpan: true });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const first = exporter.flush();
      await vi.advanceTimersByTimeAsync(100);
      const second = exporter.flush();
      await vi.advanceTimersByTimeAsync(399);
      expect(await settled(first)).toBe(false);
      expect(await settled(second)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(first)).toBe(true);
      expect(await settled(second)).toBe(true);
    });

    it('does not disable llmobs when shutdown overlaps a running grace wait', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key', flushGraceMs: 500 });
      const span = createMockSpan({ traceId: 'trace-grace', isRootSpan: true });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const flushing = exporter.flush();
      await vi.advanceTimersByTimeAsync(100);
      const shuttingDown = exporter.shutdown();
      await vi.advanceTimersByTimeAsync(399);
      expect(await settled(shuttingDown)).toBe(false);
      expect(mockDisable).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(flushing)).toBe(true);
      expect(await settled(shuttingDown)).toBe(true);
      expect(mockDisable).toHaveBeenCalled();
    });
  });

  describe('model info for LLM spans', () => {
    it('includes modelName and modelProvider for llm spans (MODEL_INFERENCE)', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.MODEL_INFERENCE,
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockTrace).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'llm',
          modelName: 'gpt-4',
          modelProvider: 'openai',
        }),
        expect.any(Function),
      );
    });

    it('drops empty user messages from MODEL_INFERENCE input annotations', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.MODEL_INFERENCE,
        input: [
          { role: 'user', content: '' },
          { role: 'system', content: 'You are helpful' },
          { role: 'user', content: 'Hello' },
          { role: 'user', content: '   ' },
        ],
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          inputData: [
            { role: 'system', content: 'You are helpful' },
            { role: 'user', content: 'Hello' },
          ],
        }),
      );
    });

    it('inherits modelName/modelProvider from parent MODEL_GENERATION onto MODEL_INFERENCE descendants', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const generation = createMockSpan({
        id: 'gen',
        traceId: 'trace-inherit',
        isRootSpan: true,
        type: SpanType.MODEL_GENERATION,
        attributes: { model: 'gpt-4o', provider: 'openai' },
      });
      const step = createMockSpan({
        id: 'step',
        traceId: 'trace-inherit',
        isRootSpan: false,
        parentSpanId: 'gen',
        type: SpanType.MODEL_STEP,
        attributes: {},
      });
      const inference = createMockSpan({
        id: 'inf',
        traceId: 'trace-inherit',
        isRootSpan: false,
        parentSpanId: 'step',
        type: SpanType.MODEL_INFERENCE,
        attributes: {},
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, step));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, inference));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, generation));

      const llmCall = mockTrace.mock.calls.find(c => c[0].kind === 'llm');
      expect(llmCall?.[0]).toEqual(
        expect.objectContaining({ kind: 'llm', modelName: 'gpt-4o', modelProvider: 'openai' }),
      );
    });

    it('does not include model info for non-llm spans', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.TOOL_CALL,
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const traceCall = mockTrace.mock.calls[0][0];
      expect(traceCall.modelName).toBeUndefined();
      expect(traceCall.modelProvider).toBeUndefined();
    });
  });

  describe('error handling in export', () => {
    it('catches and logs errors from dd-trace during export', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const loggerSpy = vi.spyOn((exporter as any).logger, 'error');

      // Make mockTrace throw an error
      mockTrace.mockImplementationOnce(() => {
        throw new Error('dd-trace internal error');
      });

      const span = createMockSpan({ id: 'error-span', name: 'error-test' });

      // Should not throw
      await expect(
        exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span)),
      ).resolves.not.toThrow();

      // Should log the error
      expect(loggerSpy).toHaveBeenCalledWith(
        'Datadog exporter error',
        expect.objectContaining({
          error: expect.any(Error),
          eventType: 'span_ended',
          spanId: 'error-span',
          spanName: 'error-test',
        }),
      );
    });

    it('continues processing after errors in export', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      // First call throws, second succeeds
      mockTrace
        .mockImplementationOnce(() => {
          throw new Error('temporary error');
        })
        .mockImplementation((_options: any, fn: (span: any) => void) => {
          const ddSpan = { id: 'recovered', setTag: vi.fn() };
          capturedSpans.push(ddSpan);
          return fn(ddSpan);
        });

      const span1 = createMockSpan({ id: 'span-1', traceId: 'trace-1', isRootSpan: true });
      const span2 = createMockSpan({ id: 'span-2', traceId: 'trace-2', isRootSpan: true });

      // First span fails
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span1));
      // Second span should still work
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span2));

      // Second call should have succeeded
      expect(mockTrace).toHaveBeenCalledTimes(2);
      expect(capturedSpans).toHaveLength(1); // Only second span captured
    });
  });

  describe('attribute forwarding', () => {
    it('forwards custom tool attributes to metadata', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.TOOL_CALL,
        attributes: {
          toolId: 'search-tool',
          toolName: 'web_search',
          customAttr: 'custom-value',
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: expect.objectContaining({
            toolId: 'search-tool',
            toolName: 'web_search',
            customAttr: 'custom-value',
          }),
        }),
      );
    });

    it('forwards workflow step attributes to metadata', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.WORKFLOW_STEP,
        attributes: {
          stepId: 'step-1',
          stepName: 'validate-input',
          retryCount: 2,
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: expect.objectContaining({
            stepId: 'step-1',
            stepName: 'validate-input',
            retryCount: 2,
          }),
        }),
      );
    });

    it('merges span.metadata with span.attributes in metadata', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.TOOL_CALL,
        metadata: { userTag: 'important', priority: 'high' },
        attributes: {
          toolId: 'calc-tool',
          duration: 150,
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: expect.objectContaining({
            userTag: 'important',
            priority: 'high',
            toolId: 'calc-tool',
            duration: 150,
          }),
        }),
      );
    });

    it('excludes known LLM fields from attribute forwarding', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.MODEL_INFERENCE,
        metadata: { userKey: 'userValue' },
        attributes: {
          model: 'gpt-4', // Should be excluded (used for modelName)
          provider: 'openai', // Should be excluded (used for modelProvider)
          usage: { inputTokens: 100, outputTokens: 50 }, // Should be excluded (used for metrics)
          parameters: { temperature: 0.7 }, // Should be forwarded to metadata (model settings)
          customLlmAttr: 'preserved', // Should be included
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // Verify model/provider are used for trace options
      expect(mockTrace).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'gpt-4',
          modelProvider: 'openai',
        }),
        expect.any(Function),
      );

      // Verify usage is in metrics
      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metrics: expect.objectContaining({
            inputTokens: 100,
            outputTokens: 50,
          }),
        }),
      );

      // Verify excluded fields are NOT in metadata, but custom attrs are
      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: expect.objectContaining({
            userKey: 'userValue',
            customLlmAttr: 'preserved',
          }),
        }),
      );

      // Get the actual metadata passed to annotate
      const annotateCall = mockAnnotate.mock.calls[0][1];
      expect(annotateCall.metadata).not.toHaveProperty('model');
      expect(annotateCall.metadata).not.toHaveProperty('provider');
      expect(annotateCall.metadata).not.toHaveProperty('usage');
      // parameters carries model settings (temperature, reasoning_effort) and must
      // be forwarded to metadata so it reaches Datadog.
      expect(annotateCall.metadata).toHaveProperty('parameters');
      expect(annotateCall.metadata.parameters).toMatchObject({ temperature: 0.7 });
    });

    it('sends the provider-reported cost of a MODEL_INFERENCE span as total_cost', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.MODEL_INFERENCE,
        attributes: {
          usage: { inputTokens: 100, outputTokens: 50 },
          costContext: { estimatedCost: 0.0012, costUnit: 'USD', costMetadata: { source: 'provider_reported' } },
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metrics: expect.objectContaining({ inputTokens: 100, outputTokens: 50, total_cost: 0.0012 }),
        }),
      );
    });

    it('does not emit usage metrics on MODEL_STEP under the current hierarchy', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.MODEL_STEP,
        attributes: {
          // Step duplicates usage for backward compat, but tokens belong on
          // MODEL_INFERENCE now to avoid double-counting cost in Datadog.
          usage: { inputTokens: 100, outputTokens: 50 },
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const stepCalls = mockAnnotate.mock.calls.filter(c => c[1]?.metrics);
      expect(stepCalls).toHaveLength(0);
    });

    it('emits usage metrics on MODEL_STEP under legacy hierarchy', async () => {
      __setObservabilityFeaturesForTest(undefined);
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.MODEL_STEP,
        attributes: {
          usage: { inputTokens: 100, outputTokens: 50 },
        },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metrics: expect.objectContaining({ inputTokens: 100, outputTokens: 50 }),
        }),
      );
    });

    it('handles spans without attributes gracefully', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.GENERIC,
        metadata: { onlyMeta: true },
        attributes: undefined,
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: { onlyMeta: true },
        }),
      );
    });

    it('handles spans without metadata or attributes', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        type: SpanType.GENERIC,
        metadata: undefined,
        attributes: undefined,
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      // Should still call trace but annotations should not include empty metadata
      expect(mockTrace).toHaveBeenCalled();
      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      // If metadata is included, it should not be an empty object
      if (annotateCall?.metadata) {
        expect(Object.keys(annotateCall.metadata).length).toBeGreaterThan(0);
      }
    });
  });

  describe('requestContextKeys', () => {
    it('promotes listed metadata keys to flat tags', async () => {
      const exporter = new DatadogExporter({
        mlApp: 'test',
        apiKey: 'test-key',
        requestContextKeys: ['tenantId', 'agentId'],
      });

      const span = createMockSpan({
        type: SpanType.GENERIC,
        metadata: { tenantId: 'tenant-123', agentId: 'agent-456', otherKey: 'stays-in-metadata' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      // Promoted keys appear as flat tags
      expect(annotateCall?.tags).toMatchObject({ tenantId: 'tenant-123', agentId: 'agent-456' });
      // Promoted keys are NOT duplicated in metadata
      expect(annotateCall?.metadata).not.toHaveProperty('tenantId');
      expect(annotateCall?.metadata).not.toHaveProperty('agentId');
      // Keys not listed remain in metadata
      expect(annotateCall?.metadata).toMatchObject({ otherKey: 'stays-in-metadata' });
    });

    it('does not affect metadata when requestContextKeys is not set', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      const span = createMockSpan({
        type: SpanType.GENERIC,
        metadata: { tenantId: 'tenant-123', someKey: 'some-value' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      // All metadata stays in metadata when no requestContextKeys configured
      expect(annotateCall?.metadata).toMatchObject({ tenantId: 'tenant-123', someKey: 'some-value' });
    });

    it('merges promoted context keys with existing span tags', async () => {
      const exporter = new DatadogExporter({
        mlApp: 'test',
        apiKey: 'test-key',
        requestContextKeys: ['tenantId'],
      });

      const span = createMockSpan({
        type: SpanType.GENERIC,
        metadata: { tenantId: 'tenant-abc' },
        tags: ['production', 'instance_name:api-server'],
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      expect(annotateCall?.tags).toMatchObject({
        tenantId: 'tenant-abc',
        production: true,
        instance_name: 'api-server',
      });
    });

    it('handles empty requestContextKeys array gracefully', async () => {
      const exporter = new DatadogExporter({
        mlApp: 'test',
        apiKey: 'test-key',
        requestContextKeys: [],
      });

      const span = createMockSpan({
        type: SpanType.GENERIC,
        metadata: { tenantId: 'tenant-123' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      // All metadata stays in metadata when requestContextKeys is empty
      expect(annotateCall?.metadata).toMatchObject({ tenantId: 'tenant-123' });
    });

    it('promotes matching keys from span.attributes to flat tags', async () => {
      const exporter = new DatadogExporter({
        mlApp: 'test',
        apiKey: 'test-key',
        requestContextKeys: ['tenantId', 'agentId'],
      });

      const span = createMockSpan({
        type: SpanType.GENERIC,
        // Keys stored in span.attributes rather than span.metadata
        attributes: { tenantId: 'tenant-from-attrs', agentId: 'agent-from-attrs', otherAttr: 'stays' },
        metadata: { someKey: 'some-value' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      // Keys from attributes are promoted to flat tags
      expect(annotateCall?.tags).toMatchObject({ tenantId: 'tenant-from-attrs', agentId: 'agent-from-attrs' });
      // Promoted attribute keys are NOT duplicated in metadata
      expect(annotateCall?.metadata).not.toHaveProperty('tenantId');
      expect(annotateCall?.metadata).not.toHaveProperty('agentId');
      // Non-promoted attribute keys and metadata stay in metadata
      expect(annotateCall?.metadata).toMatchObject({ otherAttr: 'stays', someKey: 'some-value' });
    });

    it('metadata wins over attributes when both have the same requestContextKey', async () => {
      const exporter = new DatadogExporter({
        mlApp: 'test',
        apiKey: 'test-key',
        requestContextKeys: ['tenantId'],
      });

      const span = createMockSpan({
        type: SpanType.GENERIC,
        attributes: { tenantId: 'tenant-from-attrs' },
        metadata: { tenantId: 'tenant-from-metadata' },
      });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const annotateCall = mockAnnotate.mock.calls[0]?.[1];
      // metadata value wins
      expect(annotateCall?.tags).toMatchObject({ tenantId: 'tenant-from-metadata' });
    });
  });

  describe('timer cancellation on new activity', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('cancels cleanup timer when new span arrives for same trace', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      const rootSpan = createMockSpan({
        id: 'root',
        traceId: 'trace-reactivate',
        isRootSpan: true,
      });

      // Start and end root span to trigger cleanup timer
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, rootSpan));
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, rootSpan));

      // Timer should be scheduled
      let state = (exporter as any).traceState.get('trace-reactivate');
      expect(state?.cleanupTimer).toBeDefined();

      // Advance time partially (not full 60s)
      await vi.advanceTimersByTimeAsync(30_000);

      // State should still exist
      expect((exporter as any).traceState.has('trace-reactivate')).toBe(true);

      // New late span arrives
      const lateChild = createMockSpan({
        id: 'late-child',
        traceId: 'trace-reactivate',
        isRootSpan: false,
        parentSpanId: 'root',
      });
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, lateChild));

      // Timer should have been canceled and reset
      state = (exporter as any).traceState.get('trace-reactivate');
      // The late child should have been emitted and a new timer scheduled
      expect(mockTrace).toHaveBeenCalledTimes(2);

      // Complete the full 60s from the new timer
      await vi.advanceTimersByTimeAsync(60_000);

      // Now state should be cleaned up
      expect((exporter as any).traceState.has('trace-reactivate')).toBe(false);
    });
  });

  describe('onScoreEvent', () => {
    let exporter: DatadogExporter;

    beforeEach(() => {
      exporter = new DatadogExporter({ mlApp: 'test-app', apiKey: 'test-key', flushGraceMs: 0 });
    });

    afterEach(async () => {
      await exporter.shutdown();
    });

    it('submits an evaluation for a span that was previously emitted', async () => {
      const span = createMockSpan();
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      await exporter.onScoreEvent({
        type: 'score',
        score: {
          scoreId: 'sc-1',
          timestamp: new Date('2024-01-01T00:01:00Z'),
          traceId: span.traceId,
          spanId: span.id,
          scorerId: 'accuracy',
          scorerName: 'Accuracy',
          score: 0.92,
          reason: 'good',
          metadata: { foo: 'bar' },
        },
      } as any);

      expect(mockSubmitEvaluation).toHaveBeenCalledTimes(1);
      const [ctx, opts] = mockSubmitEvaluation.mock.calls[0];
      expect(ctx).toEqual({ traceId: 'dd-trace-id', spanId: expect.any(String) });
      expect(opts).toMatchObject({
        label: 'Accuracy',
        value: 0.92,
        metricType: 'score',
        mlApp: 'test-app',
        reasoning: 'good',
        metadata: { foo: 'bar' },
      });
    });

    it('drops scores for unknown spans', async () => {
      await exporter.onScoreEvent({
        type: 'score',
        score: {
          scoreId: 'sc-1',
          timestamp: new Date(),
          traceId: 'unknown-trace',
          spanId: 'unknown-span',
          scorerId: 'x',
          score: 1,
        },
      } as any);

      expect(mockSubmitEvaluation).not.toHaveBeenCalled();
    });

    it('drops scores when SPAN_ENDED has not yet been processed for the target span', async () => {
      const span = createMockSpan();
      // SPAN_STARTED only — the dd-span tree is not flushed until the root SPAN_ENDED fires.
      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, span));

      await exporter.onScoreEvent({
        type: 'score',
        score: {
          scoreId: 'sc-early',
          timestamp: new Date(),
          traceId: span.traceId,
          spanId: span.id,
          scorerId: 'accuracy',
          score: 0.5,
        },
      } as any);

      expect(mockSubmitEvaluation).not.toHaveBeenCalled();
    });
  });

  describe('DatadogExporter span links', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('passes links to llmobs.trace as Datadog contexts resolved from W3C traceparents', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });
      const span = createMockSpan({
        links: [
          { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' },
          { traceId: 'abc', spanId: 'def' },
        ],
      } as Partial<AnyExportedSpan>);

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockTrace.mock.calls[0]![0].links).toEqual([
        { context: { fromTraceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' } },
      ]);
      await exporter.shutdown();
    });

    it('passes no links for a span without links', async () => {
      const exporter = new DatadogExporter({ mlApp: 'test', apiKey: 'test-key' });

      await exporter.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, createMockSpan()));

      expect(mockTrace.mock.calls[0]![0]).not.toHaveProperty('links');
      await exporter.shutdown();
    });
  });
});
