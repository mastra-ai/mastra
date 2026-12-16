/**
 * Tests for Datadog Bridge
 *
 * Uses mock dd-trace to verify that the bridge keeps a single eager dd span
 * per Mastra span lifecycle and does not create a second synthetic span tree
 * via llmobs.trace().
 */

/// <reference types="node" />

import type {
  TracingEvent,
  AnyExportedSpan,
  CreateSpanOptions,
  ScoreEvent,
  SpanType as SpanTypeGeneric,
} from '@mastra/core/observability';
import { SamplingStrategyType, SpanType, TracingEventType } from '@mastra/core/observability';
import { DefaultObservabilityInstance } from '@mastra/observability';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  capturedApmSpans,
  llmobsRegistrations,
  mockAnnotate,
  mockDisable,
  mockEnable,
  mockExporterFlush,
  mockFlush,
  mockInit,
  mockLlmobsActivate,
  mockScopeActivate,
  mockScopeActive,
  mockStartSpan,
  mockSubmitEvaluation,
  mockTrace,
} = vi.hoisted(() => {
  let currentScopeSpan: any = undefined;
  let apmSpanCounter = 0;
  let rootTraceCounter = 0;

  const apmSpans: any[] = [];
  const registrations: Array<{ span: any; options: any }> = [];

  const activate = vi.fn((span: any, fn: () => any) => {
    const previous = currentScopeSpan;
    currentScopeSpan = span;
    try {
      return fn();
    } finally {
      currentScopeSpan = previous;
    }
  });

  const active = vi.fn(() => currentScopeSpan);

  const llmobsActivate = vi.fn((span: any, _options: any, fn: () => any) => fn());

  const startSpan = vi.fn((name: string, options?: any) => {
    apmSpanCounter++;

    const parent = options?.childOf;
    const spanHex = apmSpanCounter.toString(16).padStart(16, '0');
    const traceHex = parent?.context?.()?.toTraceId?.(true) ?? (++rootTraceCounter).toString(16).padStart(32, '0');

    const span = {
      _name: name,
      _options: options,
      finish: vi.fn(),
      setTag: vi.fn(),
      addLinks: vi.fn(),
      context: vi.fn(() => ({
        toSpanId: (hex?: boolean) => (hex ? spanHex : BigInt(`0x${spanHex}`).toString(10)),
        toTraceId: (hex?: boolean) => (hex ? traceHex : BigInt(`0x${traceHex.slice(-16)}`).toString(10)),
      })),
    };

    apmSpans.push(span);
    return span;
  });

  return {
    capturedApmSpans: apmSpans,
    llmobsRegistrations: registrations,
    mockAnnotate: vi.fn(),
    mockDisable: vi.fn(),
    mockEnable: vi.fn(),
    mockExporterFlush: vi.fn((done?: (error?: unknown) => void) => done?.()),
    mockFlush: vi.fn().mockResolvedValue(undefined),
    mockInit: vi.fn(),
    mockLlmobsActivate: llmobsActivate,
    mockScopeActivate: activate,
    mockScopeActive: active,
    mockStartSpan: startSpan,
    mockSubmitEvaluation: vi.fn(),
    mockTrace: vi.fn(),
  };
});

vi.mock('dd-trace', () => {
  const mockTagger = {
    registerLLMObsSpan: vi.fn((span: any, options: any) => {
      llmobsRegistrations.push({ span, options });
    }),
  };

  return {
    default: {
      init: mockInit,
      startSpan: mockStartSpan,
      llmobs: {
        _tagger: mockTagger,
        _activate: mockLlmobsActivate,
        enable: mockEnable,
        disable: mockDisable,
        annotate: mockAnnotate,
        flush: mockFlush,
        trace: mockTrace,
        submitEvaluation: mockSubmitEvaluation,
      },
      _tracer: {
        started: false,
        _exporter: {
          flush: mockExporterFlush,
        },
      },
      extract: (_format: string, carrier: { traceparent: string }) => ({ fromTraceparent: carrier.traceparent }),
      scope: () => ({
        activate: mockScopeActivate,
        active: mockScopeActive,
      }),
    },
  };
});

import { DatadogBridge } from './bridge';
import { __setObservabilityFeaturesForTest } from './features';

function createMockSpan(overrides: Partial<AnyExportedSpan> = {}): AnyExportedSpan {
  return {
    id: '0000000000000001',
    traceId: '00000000000000000000000000000001',
    name: 'test-span',
    type: SpanType.GENERIC,
    startTime: new Date('2024-01-01T00:00:00Z'),
    endTime: new Date('2024-01-01T00:00:01Z'),
    isEvent: false,
    isRootSpan: true,
    ...overrides,
  } as AnyExportedSpan;
}

function createTracingEvent(type: TracingEventType, span: AnyExportedSpan): TracingEvent {
  return { type, exportedSpan: span } as TracingEvent;
}

function createScoreEvent(overrides: Partial<ScoreEvent['score']> = {}): ScoreEvent {
  return {
    type: 'score',
    score: {
      id: 'score-1',
      traceId: '00000000000000000000000000000001',
      spanId: '0000000000000001',
      scorerId: 'scorer-1',
      scorerName: 'Quality scorer',
      score: 0.75,
      timestamp: new Date('2024-01-01T00:00:02Z'),
      ...overrides,
    },
  } as ScoreEvent;
}

function createMockSpanOptions(
  overrides: Partial<CreateSpanOptions<SpanTypeGeneric>> = {},
): CreateSpanOptions<SpanTypeGeneric> {
  return {
    name: 'test-span',
    type: SpanType.GENERIC as SpanTypeGeneric,
    ...overrides,
  } as CreateSpanOptions<SpanTypeGeneric>;
}

describe('DatadogBridge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedApmSpans.length = 0;
    llmobsRegistrations.length = 0;
    mockExporterFlush.mockImplementation((done?: (error?: unknown) => void) => done?.());
    delete process.env.DD_API_KEY;
    delete process.env.DD_LLMOBS_ML_APP;
    delete process.env.DD_SITE;
    delete process.env.DD_LLMOBS_AGENTLESS_ENABLED;
    __setObservabilityFeaturesForTest(new Set(['model-inference-span']));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __setObservabilityFeaturesForTest(new Set(['model-inference-span']));
  });

  describe('configuration', () => {
    it('initializes with valid config', () => {
      const bridge = new DatadogBridge({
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
      expect(bridge.name).toBe('datadog-bridge');
    });

    it('disables bridge when mlApp is missing', () => {
      const bridge = new DatadogBridge({});
      expect(mockEnable).not.toHaveBeenCalled();
      expect(bridge['isDisabled']).toBe(true);
    });

    it('disables bridge when agentless mode lacks apiKey', () => {
      const bridge = new DatadogBridge({
        mlApp: 'test-app',
        agentless: true,
      });
      expect(mockEnable).not.toHaveBeenCalled();
      expect(bridge['isDisabled']).toBe(true);
    });
  });

  describe('createSpan', () => {
    it('creates a single eager APM span and returns dd-trace ids', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });

      const result = bridge.createSpan(createMockSpanOptions({ name: 'my-agent' }));

      expect(mockStartSpan).toHaveBeenCalledWith('my-agent', expect.any(Object));
      expect(result).toEqual({
        spanId: '0000000000000001',
        traceId: '00000000000000000000000000000001',
        parentSpanId: undefined,
      });
    });

    it('preserves a resumed Mastra parent instead of marking it as external', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'resume-parent',
        name: 'resume-parent-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
      });

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'resumed-agent',
        parentSpanId: '1234567890abcdef',
      })!;

      expect(span.exportSpan().parentSpanId).toBe('1234567890abcdef');
      expect(span.exportSpan().externalParentSpanId).toBeUndefined();

      span.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    it('keeps a resumed Mastra parent instead of adopting the active dd-trace scope', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'resume-under-ambient',
        name: 'resume-under-ambient-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
      });

      const requestSpan = {
        context: () => ({
          toSpanId: () => 'aaaaaaaaaaaaaaaa',
          toTraceId: () => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }),
      };
      mockScopeActive.mockReturnValueOnce(requestSpan);

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'resumed-agent',
        parentSpanId: '1234567890abcdef',
      })!;

      expect(span.exportSpan().parentSpanId).toBe('1234567890abcdef');
      expect(span.exportSpan().externalParentSpanId).toBe('aaaaaaaaaaaaaaaa');

      span.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    it('marks a bridged root external when it inherits the active dd-trace scope', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'bridged-root',
        name: 'bridged-root-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
      });

      const requestSpan = {
        context: () => ({
          toSpanId: () => 'aaaaaaaaaaaaaaaa',
          toTraceId: () => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }),
      };
      mockScopeActive.mockReturnValueOnce(requestSpan);

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'bridged-root-agent',
      })!;

      expect(span.exportSpan().parentSpanId).toBeUndefined();
      expect(span.exportSpan().externalParentSpanId).toBe('aaaaaaaaaaaaaaaa');

      span.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    it('starts a live scorer run in its own trace, linked to the run it scored', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'live-scorer',
        name: 'live-scorer-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
      });
      const scored = { traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', spanId: 'cccccccccccccccc' };
      const requestSpan = {
        context: () => ({ toSpanId: () => 'aaaaaaaaaaaaaaaa', toTraceId: () => scored.traceId }),
      };

      // A live scorer starts after the scored run, with that run's request span still the active scope.
      const span = mockScopeActivate(requestSpan, () =>
        tracing.startSpan({
          type: SpanType.SCORER_RUN,
          name: "scorer run: 'answered'",
          metadata: { targetTraceId: scored.traceId, targetSpanId: scored.spanId },
        }),
      )!;

      expect(span.traceId).not.toBe(scored.traceId);
      expect(span.exportSpan().externalParentSpanId).toBeUndefined();
      expect(capturedApmSpans[0]._options.links).toEqual([
        { context: { fromTraceparent: `00-${scored.traceId}-${scored.spanId}-01` } },
      ]);

      span.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    it('does not start a dd span for types dropped by excludeSpanTypes, so the trace still finishes', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'exclude-chunks',
        name: 'exclude-chunks-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
        excludeSpanTypes: [SpanType.MODEL_CHUNK],
      });

      const agentRun = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent run' })!;
      const generation = agentRun.createChildSpan({ type: SpanType.MODEL_GENERATION, name: 'llm' });
      for (let i = 0; i < 3; i++) {
        generation.createChildSpan({ type: SpanType.MODEL_CHUNK, name: 'chunk' }).end();
      }
      generation.end();
      agentRun.end();
      await tracing.flush();

      // dd-trace only exports a trace once every started span has finished.
      expect(capturedApmSpans.map(span => span._name)).toEqual(['agent run', 'llm']);
      for (const apmSpan of capturedApmSpans) {
        expect(apmSpan.finish).toHaveBeenCalledTimes(1);
      }
      expect(bridge['ddSpanMap'].size).toBe(0);
      await bridge.shutdown();
    });

    it('parents children of an excluded span to the nearest exported dd span', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'exclude-middle',
        name: 'exclude-middle-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
        excludeSpanTypes: [SpanType.MODEL_GENERATION],
      });

      const agentRun = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent run' })!;
      const generation = agentRun.createChildSpan({ type: SpanType.MODEL_GENERATION, name: 'llm' });
      const tool = generation.createChildSpan({ type: SpanType.TOOL_CALL, name: 'tool' });

      expect(generation.traceId).toBe(agentRun.traceId);
      expect(tool.traceId).toBe(agentRun.traceId);
      expect(tool.exportSpan().parentSpanId).toBe(agentRun.id);
      expect(capturedApmSpans.map(span => span._name)).toEqual(['agent run', 'tool']);
      expect(capturedApmSpans[1]._options).toEqual({ childOf: capturedApmSpans[0] });

      tool.end();
      generation.end();
      agentRun.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    it('runs code inside an excluded span in the nearest exported dd span', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'exclude-tool',
        name: 'exclude-tool-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
        excludeSpanTypes: [SpanType.TOOL_CALL],
      });

      const agentRun = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent run' })!;
      const tool = agentRun.createChildSpan({ type: SpanType.TOOL_CALL, name: 'tool' });
      const agentRunApmSpan = capturedApmSpans[0];

      await tool.executeInContext(async () => {});
      tool.executeInContextSync(() => {});

      expect(capturedApmSpans).toHaveLength(1);
      expect(mockScopeActivate).toHaveBeenCalledTimes(2);
      expect(mockScopeActivate).toHaveBeenNthCalledWith(1, agentRunApmSpan, expect.any(Function));
      expect(mockScopeActivate).toHaveBeenNthCalledWith(2, agentRunApmSpan, expect.any(Function));

      tool.end();
      agentRun.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    it('registers the eager span with the LLMObs tagger', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      bridge.createSpan(createMockSpanOptions({ name: 'my-agent', type: SpanType.AGENT_RUN as SpanTypeGeneric }));

      expect(llmobsRegistrations).toHaveLength(1);
      expect(llmobsRegistrations[0]?.options).toMatchObject({
        kind: 'agent',
        name: 'my-agent',
      });
      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('propagates trace-level user and session context from the root span to descendants', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const rootResult = bridge.createSpan(
        createMockSpanOptions({
          name: 'root',
          metadata: {
            userId: 'user-123',
            sessionId: 'session-456',
          },
        }),
      )!;

      bridge.createSpan(
        createMockSpanOptions({
          name: 'child',
          parent: {
            id: rootResult.spanId,
            traceId: rootResult.traceId,
            isInternal: false,
            metadata: {},
            getParentSpanId: () => undefined,
          } as any,
        }),
      );

      expect(llmobsRegistrations[1]?.options).toMatchObject({
        userId: 'user-123',
        sessionId: 'session-456',
      });
    });

    it('uses the parent dd span when creating a child span', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const parentResult = bridge.createSpan(createMockSpanOptions({ name: 'parent' }))!;
      const parentApmSpan = capturedApmSpans[0];
      const mockParent = {
        id: parentResult.spanId,
        traceId: parentResult.traceId,
        isInternal: false,
        metadata: {},
        getParentSpanId: () => undefined,
      };

      const childResult = bridge.createSpan(
        createMockSpanOptions({
          name: 'child',
          parent: mockParent as any,
        }),
      )!;

      expect(childResult.parentSpanId).toBe(parentResult.spanId);
      expect(childResult.traceId).toBe(parentResult.traceId);
      expect(capturedApmSpans[1]._options).toEqual({ childOf: parentApmSpan });
      expect(llmobsRegistrations[1]?.options.parent).toBe(parentApmSpan);
    });

    it('falls back to the active dd-trace scope when no explicit parent exists', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const requestSpan = {
        context: () => ({
          toSpanId: () => 'aaaaaaaaaaaaaaaa',
          toTraceId: () => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }),
      };
      mockScopeActive.mockReturnValueOnce(requestSpan);

      const result = bridge.createSpan(createMockSpanOptions())!;

      expect(mockStartSpan).toHaveBeenCalledWith('test-span', { childOf: requestSpan });
      expect(result.parentSpanId).toBeUndefined();
      expect(result.externalParentSpanId).toBe('aaaaaaaaaaaaaaaa');
      expect(result.traceId).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      expect(llmobsRegistrations[0]?.options.parent).toBeUndefined();
    });

    it('falls back to the active distributed dd-trace scope when an explicit external parent is missing from the bridge map', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const requestSpan = {
        context: () => ({
          toSpanId: () => 'aaaaaaaaaaaaaaaa',
          toTraceId: () => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }),
      };
      mockScopeActive.mockReturnValueOnce(requestSpan);

      const result = bridge.createSpan(
        createMockSpanOptions({
          parent: {
            id: 'missing-parent-id',
            traceId: 'cccccccccccccccccccccccccccccccc',
            isInternal: false,
            metadata: {},
            getParentSpanId: () => undefined,
          } as any,
        }),
      )!;

      expect(mockStartSpan).toHaveBeenCalledWith('test-span', { childOf: requestSpan });
      expect(result.parentSpanId).toBeUndefined();
      expect(result.externalParentSpanId).toBe('aaaaaaaaaaaaaaaa');
      expect(result.traceId).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      expect(llmobsRegistrations[0]?.options.parent).toBe(requestSpan);
    });

    it('uses the distributed APM parent for LLMObs when an external parent exists but is not in the local bridge map', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const distributedParent = {
        context: () => ({
          toSpanId: () => 'aaaaaaaaaaaaaaaa',
          toTraceId: () => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }),
      };
      mockScopeActive.mockReturnValueOnce(distributedParent);

      bridge.createSpan(
        createMockSpanOptions({
          parent: {
            id: 'missing-parent-id',
            traceId: 'cccccccccccccccccccccccccccccccc',
            isInternal: false,
            metadata: {},
            getParentSpanId: () => undefined,
          } as any,
        }),
      )!;

      expect(llmobsRegistrations[0]?.options.parent).toBe(distributedParent);
    });

    it('registers MODEL_INFERENCE as llm kind with its own model/provider attributes', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      bridge.createSpan(
        createMockSpanOptions({
          name: 'inference',
          type: SpanType.MODEL_INFERENCE as SpanTypeGeneric,
          attributes: { model: 'gpt-5.4', provider: 'openai' },
          parent: {
            id: 'step-id',
            traceId: 'gen-trace',
            type: SpanType.MODEL_STEP,
            isInternal: false,
            metadata: {},
            attributes: {},
            getParentSpanId: () => undefined,
          } as any,
        }),
      );

      expect(llmobsRegistrations[0]?.options).toMatchObject({
        kind: 'llm',
        modelName: 'gpt-5.4',
        modelProvider: 'openai',
      });
    });

    it('falls back to legacy MODEL_STEP-as-llm with inherited model info when feature is unavailable', () => {
      __setObservabilityFeaturesForTest(undefined);
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      bridge.createSpan(
        createMockSpanOptions({
          name: 'step',
          type: SpanType.MODEL_STEP as SpanTypeGeneric,
          parent: {
            id: 'gen-id',
            traceId: 'gen-trace',
            type: SpanType.MODEL_GENERATION,
            isInternal: false,
            metadata: {},
            attributes: { model: 'gpt-5.4', provider: 'openai' },
            getParentSpanId: () => undefined,
          } as any,
        }),
      );

      expect(llmobsRegistrations[0]?.options).toMatchObject({
        kind: 'llm',
        modelName: 'gpt-5.4',
        modelProvider: 'openai',
      });
    });
  });

  describe('span links', () => {
    const startLink = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' };
    const lateLink = { traceId: '1af7651916cd43dd8448eb211c80319c', spanId: 'c7ad6b7169203331' };

    it('starts the APM span with links resolved from W3C traceparents', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      bridge.createSpan(createMockSpanOptions({ links: [startLink, { traceId: 'xyz', spanId: 'xyz' }] }));

      expect(capturedApmSpans[0]._options.links).toEqual([
        { context: { fromTraceparent: `00-${startLink.traceId}-${startLink.spanId}-01` } },
      ]);
    });

    it('adds links set after the span started before it finishes', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions({ links: [startLink] }))!;
      const apmSpan = capturedApmSpans[0];

      await bridge.exportTracingEvent(
        createTracingEvent(
          TracingEventType.SPAN_ENDED,
          createMockSpan({ id: spanResult.spanId, traceId: spanResult.traceId, links: [startLink, lateLink] } as any),
        ),
      );

      expect(apmSpan.addLinks).toHaveBeenCalledTimes(1);
      expect(apmSpan.addLinks).toHaveBeenCalledWith([
        { context: { fromTraceparent: `00-${lateLink.traceId}-${lateLink.spanId}-01` } },
      ]);
      expect(apmSpan.finish).toHaveBeenCalled();
    });
  });

  describe('executeInContext', () => {
    it('activates the eager dd span in scope for async functions', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      await bridge.executeInContext(spanResult.spanId, async () => {});

      expect(mockScopeActivate).toHaveBeenCalledWith(apmSpan, expect.any(Function));
      expect(mockLlmobsActivate).toHaveBeenCalledWith(apmSpan, undefined, expect.any(Function));
    });

    it('activates the eager dd span in scope for sync functions', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      bridge.executeInContextSync(spanResult.spanId, () => {});

      expect(mockScopeActivate).toHaveBeenCalledWith(apmSpan, expect.any(Function));
      expect(mockLlmobsActivate).toHaveBeenCalledWith(apmSpan, undefined, expect.any(Function));
    });

    it('falls back to direct execution when the span is not in the map', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const result = await bridge.executeInContext('nonexistent-span', async () => 42);

      expect(result).toBe(42);
      expect(mockScopeActivate).not.toHaveBeenCalled();
    });

    it('falls back to direct sync execution when the span is not in the map', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const result = bridge.executeInContextSync('nonexistent-span', () => 42);

      expect(result).toBe(42);
      expect(mockScopeActivate).not.toHaveBeenCalled();
    });
  });

  describe('span lifecycle', () => {
    it('annotates and finishes the eager dd span on span_ended', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      const span = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        input: 'hello',
        output: 'world',
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        apmSpan,
        expect.objectContaining({
          inputData: 'hello',
          outputData: 'world',
        }),
      );
      expect(apmSpan.finish).toHaveBeenCalledWith(span.endTime!.getTime());
      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('drops empty user messages from MODEL_INFERENCE input annotations', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(
        createMockSpanOptions({
          type: SpanType.MODEL_INFERENCE as SpanTypeGeneric,
        }),
      )!;
      const apmSpan = capturedApmSpans[0];

      const span = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        type: SpanType.MODEL_INFERENCE,
        input: [
          { role: 'user', content: '' },
          { role: 'system', content: 'You are helpful' },
          { role: 'user', content: 'Hello' },
          { role: 'user', content: '   ' },
        ],
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        apmSpan,
        expect.objectContaining({
          inputData: [
            { role: 'system', content: 'You are helpful' },
            { role: 'user', content: 'Hello' },
          ],
        }),
      );
    });

    it('annotates and finishes event spans on span_started', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      const startTime = new Date('2024-01-01T00:00:00Z');
      const eventSpan = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        isEvent: true,
        startTime,
        endTime: undefined,
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_STARTED, eventSpan));

      expect(apmSpan.finish).toHaveBeenCalledWith(startTime.getTime());
      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('annotates and finishes event spans on span_ended', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      const endTime = new Date('2024-01-01T00:00:05Z');
      const eventSpan = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        isEvent: true,
        output: 'tool-result',
        endTime,
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, eventSpan));

      expect(mockAnnotate).toHaveBeenCalledWith(
        apmSpan,
        expect.objectContaining({
          outputData: 'tool-result',
        }),
      );
      expect(apmSpan.finish).toHaveBeenCalledWith(endTime.getTime());
      expect(mockTrace).not.toHaveBeenCalled();
    });

    it('sets native Datadog error tags before finishing', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      const span = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        errorInfo: {
          message: 'Something went wrong',
          name: 'ValidationError',
          stack: 'ValidationError: Something went wrong',
        },
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(apmSpan.setTag).toHaveBeenCalledWith('error', true);
      expect(apmSpan.setTag).toHaveBeenCalledWith('error.message', 'Something went wrong');
      expect(apmSpan.setTag).toHaveBeenCalledWith('error.type', 'ValidationError');
    });

    it('still finishes the eager dd span when LLMObs annotation throws', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const apmSpan = capturedApmSpans[0];

      mockAnnotate.mockImplementationOnce(() => {
        throw new Error('annotation failed');
      });

      const span = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        input: { prompt: 'hello' },
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalled();
      expect(apmSpan.finish).toHaveBeenCalledWith(span.endTime!.getTime());
    });

    it('promotes requestContextKeys to flat LLMObs tags during annotation', async () => {
      const bridge = new DatadogBridge({
        mlApp: 'test',
        agentless: false,
        requestContextKeys: ['tenantId'],
      });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;

      const span = createMockSpan({
        id: spanResult.spanId,
        traceId: spanResult.traceId,
        metadata: { tenantId: 'tenant-123', other: 'value' },
      });

      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      expect(mockAnnotate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          metadata: { other: 'value' },
          tags: { tenantId: 'tenant-123' },
        }),
      );
    });

    it('forwards score events directly with Datadog decimal span ids', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;

      const datadogSpanId = BigInt(`0x${spanResult.spanId}`).toString(10);

      await bridge.onScoreEvent(
        createScoreEvent({
          traceId: spanResult.traceId,
          spanId: spanResult.spanId,
          metadata: { source: 'unit-test' },
          reason: 'looks good',
        }),
      );

      expect(mockSubmitEvaluation).toHaveBeenCalledWith(
        {
          traceId: spanResult.traceId,
          spanId: datadogSpanId,
        },
        {
          label: 'Quality scorer',
          value: 0.75,
          metricType: 'score',
          mlApp: 'test',
          timestampMs: new Date('2024-01-01T00:00:02Z').getTime(),
          reasoning: 'looks good',
          metadata: { source: 'unit-test' },
        },
      );
    });

    it('forwards score events without local finished span context', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      await bridge.onScoreEvent(
        createScoreEvent({
          traceId: 'remote-trace-id',
          spanId: '000000000000000f',
        }),
      );

      expect(mockSubmitEvaluation).toHaveBeenCalledWith(
        { traceId: 'remote-trace-id', spanId: '15' },
        expect.objectContaining({
          label: 'Quality scorer',
          value: 0.75,
          metricType: 'score',
          mlApp: 'test',
        }),
      );
    });

    it('releases stored trace context after the last span in a trace finishes', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });

      const rootResult = bridge.createSpan(
        createMockSpanOptions({
          name: 'root',
          metadata: {
            userId: 'user-123',
            sessionId: 'session-456',
          },
        }),
      )!;

      await bridge.exportTracingEvent(
        createTracingEvent(
          TracingEventType.SPAN_ENDED,
          createMockSpan({
            id: rootResult.spanId,
            traceId: rootResult.traceId,
          }),
        ),
      );

      expect(bridge['traceContext'].size).toBe(0);
      expect(bridge['openSpanCounts'].size).toBe(0);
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

    it('waits the grace period after a span was finished, then flushes the APM exporter', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 500 });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const span = createMockSpan({ id: spanResult.spanId, traceId: spanResult.traceId });
      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const flushing = bridge.flush();
      expect(mockFlush).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(499);
      expect(await settled(flushing)).toBe(false);
      expect(mockExporterFlush).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(flushing)).toBe(true);
      expect(mockExporterFlush).toHaveBeenCalled();
    });

    it('does not wait when nothing new was sent since the last flush', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 500 });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const span = createMockSpan({ id: spanResult.spanId, traceId: spanResult.traceId });
      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const first = bridge.flush();
      await vi.advanceTimersByTimeAsync(500);
      expect(await settled(first)).toBe(true);

      expect(await settled(bridge.flush())).toBe(true);
    });

    it('makes an overlapping flush join the running grace wait before flushing the APM exporter', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 500 });
      const spanResult = bridge.createSpan(createMockSpanOptions())!;
      const span = createMockSpan({ id: spanResult.spanId, traceId: spanResult.traceId });
      await bridge.exportTracingEvent(createTracingEvent(TracingEventType.SPAN_ENDED, span));

      const first = bridge.flush();
      await vi.advanceTimersByTimeAsync(100);
      const second = bridge.flush();
      await vi.advanceTimersByTimeAsync(399);
      expect(await settled(second)).toBe(false);
      expect(mockExporterFlush).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(await settled(first)).toBe(true);
      expect(await settled(second)).toBe(true);
      expect(mockExporterFlush).toHaveBeenCalled();
    });
  });

  describe('releaseSpan', () => {
    it('drops the span map entry and trace state without finishing the dd span', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const spanResult = bridge.createSpan(createMockSpanOptions({ metadata: { userId: 'user-123' } }))!;
      const apmSpan = capturedApmSpans[0];

      bridge.releaseSpan(spanResult.spanId, spanResult.traceId);

      expect(apmSpan.finish).not.toHaveBeenCalled();
      expect(bridge['ddSpanMap'].size).toBe(0);
      expect(bridge['openSpanCounts'].size).toBe(0);
      expect(bridge['traceContext'].size).toBe(0);
    });

    it('keeps trace state while other spans in the trace remain open', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false });
      const rootResult = bridge.createSpan(createMockSpanOptions({ name: 'root', metadata: { userId: 'user-123' } }))!;
      const childResult = bridge.createSpan(
        createMockSpanOptions({
          name: 'child',
          parent: {
            id: rootResult.spanId,
            traceId: rootResult.traceId,
            isInternal: false,
            metadata: {},
            getParentSpanId: () => undefined,
          } as any,
        }),
      )!;

      bridge.releaseSpan(childResult.spanId, childResult.traceId);

      expect(bridge['ddSpanMap'].size).toBe(1);
      expect(bridge['openSpanCounts'].get(rootResult.traceId)).toBe(1);
      expect(bridge['traceContext'].size).toBe(1);
    });

    it('does not double-decrement the open-span count on repeated release', () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });
      const rootResult = bridge.createSpan(createMockSpanOptions({ name: 'root', metadata: { userId: 'user-123' } }))!;
      const childResult = bridge.createSpan(
        createMockSpanOptions({
          name: 'child',
          parent: {
            id: rootResult.spanId,
            traceId: rootResult.traceId,
            isInternal: false,
            metadata: {},
            getParentSpanId: () => undefined,
          } as any,
        }),
      )!;

      bridge.releaseSpan(childResult.spanId, childResult.traceId);
      bridge.releaseSpan(childResult.spanId, childResult.traceId);
      bridge.releaseSpan('ffffffffffffffff', childResult.traceId);

      expect(bridge['openSpanCounts'].get(rootResult.traceId)).toBe(1);
      expect(bridge['traceContext'].size).toBe(1);
    });
  });

  describe('shutdown', () => {
    it('force-finishes remaining spans on shutdown', async () => {
      const bridge = new DatadogBridge({ mlApp: 'test', agentless: false, flushGraceMs: 0 });

      bridge.createSpan(createMockSpanOptions({ name: 'orphan-1' }));
      bridge.createSpan(createMockSpanOptions({ name: 'orphan-2' }));

      await bridge.shutdown();

      expect(capturedApmSpans[0].finish).toHaveBeenCalled();
      expect(capturedApmSpans[1].finish).toHaveBeenCalled();
      expect(mockExporterFlush).toHaveBeenCalled();
      expect(mockDisable).toHaveBeenCalled();
    });
  });
});
