import { APICallError } from '@internal/ai-sdk-v5';
import { RequestContext } from '@mastra/core/di';
import { MastraError } from '@mastra/core/error';
import {
  EntityType,
  InternalSpans,
  SpanType,
  SamplingStrategyType,
  TracingEventType,
} from '@mastra/core/observability';
import type {
  AnySpan,
  TracingEvent,
  ObservabilityExporter,
  ModelGenerationAttributes,
  ObservabilityInstance,
  ExportedSpan,
  LogEvent,
  MetricEvent,
  ObservabilityBridge,
} from '@mastra/core/observability';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DefaultObservabilityInstance } from './instances';

// Custom matchers for OpenTelemetry ID validation
expect.extend({
  toBeValidSpanId(received: string) {
    const spanIdRegex = /^[a-f0-9]{16}$/;
    const pass = spanIdRegex.test(received);

    if (pass) {
      return {
        message: () => `expected ${received} not to be a valid OpenTelemetry span ID (64-bit, 16 hex chars)`,
        pass: true,
      };
    }
    return {
      message: () => `expected ${received} to be a valid OpenTelemetry span ID (64-bit, 16 hex chars)`,
      pass: false,
    };
  },

  toBeValidTraceId(received: string) {
    const traceIdRegex = /^[a-f0-9]{32}$/;
    const pass = traceIdRegex.test(received);

    if (pass) {
      return {
        message: () => `expected ${received} not to be a valid OpenTelemetry trace ID (128-bit, 32 hex chars)`,
        pass: true,
      };
    }
    return {
      message: () => `expected ${received} to be a valid OpenTelemetry trace ID (128-bit, 32 hex chars)`,
      pass: false,
    };
  },
});

// TypeScript declarations for custom matchers
declare module 'vitest' {
  interface Matchers<R, T> {
    toBeValidSpanId(): R;
    toBeValidTraceId(): R;
  }
}

// Mock console for exporter tests
const mockConsole = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

vi.stubGlobal('console', mockConsole);

afterAll(() => {
  vi.unstubAllGlobals();
});

// Test exporter for capturing events
class TestExporter implements ObservabilityExporter {
  name = 'test-exporter';
  events: TracingEvent[] = [];
  logEvents: LogEvent[] = [];
  metricEvents: MetricEvent[] = [];

  async exportTracingEvent(event: TracingEvent): Promise<void> {
    this.events.push(event);
  }

  async onLogEvent(event: LogEvent): Promise<void> {
    this.logEvents.push(event);
  }

  async onMetricEvent(event: MetricEvent): Promise<void> {
    this.metricEvents.push(event);
  }

  async shutdown(): Promise<void> {
    // no-op
  }

  async flush(): Promise<void> {
    // no-op
  }

  reset(): void {
    this.events = [];
    this.logEvents = [];
    this.metricEvents = [];
  }
}

function createMockBridge(overrides: Partial<ObservabilityBridge> = {}): ObservabilityBridge {
  return {
    name: 'mock-bridge',
    exportTracingEvent: vi.fn().mockResolvedValue(undefined),
    createSpan: vi.fn().mockImplementation(({ parent }: any) => {
      if (parent) {
        return {
          spanId: `bridge-${parent.id}-child`,
          traceId: parent.traceId,
          parentSpanId: parent.id,
        };
      }

      return {
        spanId: 'bridge-root-span',
        traceId: 'bridge-root-trace',
        parentSpanId: undefined,
      };
    }),
    executeInContext: vi.fn().mockImplementation(async (_spanId: string, fn: () => Promise<any>) => fn()),
    executeInContextSync: vi.fn().mockImplementation((_spanId: string, fn: () => any) => fn()),
    flush: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('Tracing', () => {
  let testExporter: TestExporter;

  beforeEach(() => {
    vi.resetAllMocks();

    // Reset test exporter
    testExporter = new TestExporter();
  });

  describe('DefaultObservabilityInstance', () => {
    it('should create and start spans with type safety', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      // Agent span
      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
          instructions: 'Test instructions',
          maxSteps: 5,
        },
      });

      expect(agentSpan.id).toBeValidSpanId();
      expect(agentSpan.name).toBe('test-agent');
      expect(agentSpan.type).toBe(SpanType.AGENT_RUN);
      expect(agentSpan.attributes?.agentId).toBe('agent-123');
      expect(agentSpan.startTime).toBeInstanceOf(Date);
      expect(agentSpan.endTime).toBeUndefined();
      expect(agentSpan.traceId).toBeValidTraceId();
    });

    it('should create child spans with different types', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'parent-agent',
        attributes: { agentId: 'agent-123' },
      });

      const toolSpan = agentSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'child-tool',
        attributes: {
          toolId: 'tool-456',
          success: true,
        },
      });

      expect(toolSpan.id).toBeValidSpanId();
      expect(toolSpan.type).toBe(SpanType.TOOL_CALL);
      expect(toolSpan.attributes?.toolId).toBe('tool-456');
      expect(toolSpan.traceId).toBe(agentSpan.traceId); // Child spans inherit trace ID
    });

    it('should correctly set parent relationships and isRootSpan property', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      // Create root span
      const rootSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });

      // Root span should have no parent and isRootSpan should be true
      expect(rootSpan.parent).toBeUndefined();
      expect(rootSpan.isRootSpan).toBe(true);

      // Create child span
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child-llm',
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      // Child span should have parent and isRootSpan should be false
      expect(childSpan.parent).toBe(rootSpan);
      expect(childSpan.isRootSpan).toBe(false);

      // Create grandchild span
      const grandchildSpan = childSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'grandchild-tool',
        attributes: {
          toolId: 'calculator',
        },
      });

      // Grandchild should have correct parent and isRootSpan should be false
      expect(grandchildSpan.parent).toBe(childSpan);
      expect(grandchildSpan.isRootSpan).toBe(false);
    });

    it('should use the nearest external ancestor when executing an internal span in bridge context', async () => {
      const bridge = createMockBridge();
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
        bridge,
      });

      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });

      const internalStep = agentSpan.createChildSpan({
        type: SpanType.MODEL_STEP,
        name: 'internal-step',
        tracingPolicy: { internal: InternalSpans.MODEL },
      });

      await internalStep.executeInContext(async () => 'ok');

      expect(bridge.executeInContext).toHaveBeenCalledWith(agentSpan.id, expect.any(Function));
    });

    it('should use the nearest external ancestor when executing an internal span in sync bridge context', () => {
      const bridge = createMockBridge();
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
        bridge,
      });

      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });

      const internalStep = agentSpan.createChildSpan({
        type: SpanType.MODEL_STEP,
        name: 'internal-step',
        tracingPolicy: { internal: InternalSpans.MODEL },
      });

      internalStep.executeInContextSync(() => 'ok');

      expect(bridge.executeInContextSync).toHaveBeenCalledWith(agentSpan.id, expect.any(Function));
    });

    it('should use the nearest exported ancestor when executing a span that spanFilter drops in bridge context', async () => {
      const bridge = createMockBridge();
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
        bridge,
        spanFilter: span => span.type !== SpanType.TOOL_CALL,
      });

      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });

      const toolSpan = agentSpan.createChildSpan({ type: SpanType.TOOL_CALL, name: 'dropped-tool' });

      await toolSpan.executeInContext(async () => 'ok');

      expect(bridge.executeInContext).toHaveBeenCalledWith(agentSpan.id, expect.any(Function));
    });

    it('should not use an ancestor that already ended as bridge context for a span that spanFilter drops', async () => {
      const bridge = createMockBridge();
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
        bridge,
        spanFilter: span => span.name !== 'dropped-tool',
      });

      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });
      const endedTool = agentSpan.createChildSpan({ type: SpanType.TOOL_CALL, name: 'ended-tool' });
      const droppedTool = endedTool.createChildSpan({ type: SpanType.TOOL_CALL, name: 'dropped-tool' });
      endedTool.end();

      await droppedTool.executeInContext(async () => 'ok');

      expect(bridge.executeInContext).toHaveBeenCalledWith(agentSpan.id, expect.any(Function));
    });

    it('should not use a parent that already ended as bridge context for an internal span', async () => {
      const bridge = createMockBridge();
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
        bridge,
      });

      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });
      const endedTool = agentSpan.createChildSpan({ type: SpanType.TOOL_CALL, name: 'ended-tool' });
      const internalStep = endedTool.createChildSpan({
        type: SpanType.MODEL_STEP,
        name: 'internal-step',
        tracingPolicy: { internal: InternalSpans.MODEL },
      });
      endedTool.end();

      await internalStep.executeInContext(async () => 'ok');

      expect(bridge.executeInContext).toHaveBeenCalledWith(agentSpan.id, expect.any(Function));
    });

    it('should maintain consistent traceId across span hierarchy', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      // Create root span
      const rootSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-123' },
      });

      // Create child span
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child-llm',
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      // Create grandchild span
      const grandchildSpan = childSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'grandchild-tool',
        attributes: {
          toolId: 'calculator',
        },
      });

      // All spans should have the same traceId
      expect(rootSpan.traceId).toBeValidTraceId();
      expect(childSpan.traceId).toBe(rootSpan.traceId);
      expect(grandchildSpan.traceId).toBe(rootSpan.traceId);

      // But different span IDs
      expect(rootSpan.id).not.toBe(childSpan.id);
      expect(childSpan.id).not.toBe(grandchildSpan.id);
      expect(rootSpan.id).not.toBe(grandchildSpan.id);
    });

    it('should emit events throughout span lifecycle', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'test-llm',
        attributes: { model: 'gpt-4', provider: 'openai' },
      });

      // Should emit span_started
      expect(testExporter.events).toHaveLength(1);
      expect(testExporter.events[0].type).toBe(TracingEventType.SPAN_STARTED);
      expect(testExporter.events[0].exportedSpan.id).toBe(span.id);

      // Update span - cast to LLM attributes type for usage field
      span.update({ attributes: { usage: { totalTokens: 100 } } });

      // Should emit span_updated
      expect(testExporter.events).toHaveLength(2);
      expect(testExporter.events[1].type).toBe(TracingEventType.SPAN_UPDATED);
      expect((testExporter.events[1].exportedSpan.attributes as ModelGenerationAttributes).usage?.totalTokens).toBe(
        100,
      );

      // End span
      span.end({ attributes: { usage: { totalTokens: 150 } } });

      // Should emit span_ended
      expect(testExporter.events).toHaveLength(3);
      expect(testExporter.events[2].type).toBe(TracingEventType.SPAN_ENDED);
      expect(testExporter.events[2].exportedSpan.endTime).toBeInstanceOf(Date);
      expect((testExporter.events[2].exportedSpan.attributes as ModelGenerationAttributes).usage?.totalTokens).toBe(
        150,
      );
    });

    it('should handle errors with default endSpan=true', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.TOOL_CALL,
        name: 'error-tool',
        attributes: { toolId: 'failing-tool' },
      });

      const error = new MastraError({
        id: 'TOOL_ERROR',
        text: 'Tool failed',
        domain: 'TOOL',
        category: 'SYSTEM',
        details: { reason: 'timeout' },
      });

      // Error should end span by default
      span.error({ error });

      expect(span.endTime).toBeInstanceOf(Date);
      expect(span.errorInfo?.message).toBe('Tool failed');
      expect(span.errorInfo?.id).toBe('TOOL_ERROR');
      expect(span.errorInfo?.category).toBe('SYSTEM');

      // Should emit span_ended
      expect(testExporter.events).toHaveLength(2); // start + end
      expect(testExporter.events[1].type).toBe(TracingEventType.SPAN_ENDED);
    });

    it('should handle errors with explicit endSpan=false', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.TOOL_CALL,
        name: 'recoverable-tool',
        attributes: { toolId: 'retry-tool' },
      });

      const error = new Error('Recoverable error');

      // Error should NOT end span when explicitly set to false
      span.error({ error, endSpan: false });

      expect(span.endTime).toBeUndefined();
      expect(span.errorInfo?.message).toBe('Recoverable error');

      // Should emit span_updated (not ended)
      expect(testExporter.events).toHaveLength(2); // start + update
      expect(testExporter.events[1].type).toBe(TracingEventType.SPAN_UPDATED);
    });

    it('records HTTP status, URL and response body from an AI SDK APICallError', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });
      const span = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent', attributes: { agentId: 'a' } });

      span.error({
        error: new APICallError({
          message: 'Service Unavailable',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          requestBodyValues: { messages: ['secret prompt'] },
          statusCode: 503,
          responseBody: '{"error":"upstream overloaded"}',
        }),
      });

      expect(span.errorInfo?.name).toBe('AI_APICallError');
      expect(span.errorInfo?.details).toEqual({
        statusCode: 503,
        url: 'https://openrouter.ai/api/v1/chat/completions',
        isRetryable: true,
        responseBody: { error: 'upstream overloaded' },
      });
    });

    it('keeps a non-JSON provider response body as text', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });
      const span = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent', attributes: { agentId: 'a' } });

      span.error({
        error: new APICallError({
          message: 'Bad Gateway',
          url: 'https://api.example.com/v1/chat',
          requestBodyValues: {},
          statusCode: 502,
          responseBody: '<html>502 Bad Gateway</html>',
        }),
      });

      expect(span.errorInfo?.details?.responseBody).toBe('<html>502 Bad Gateway</html>');
    });

    it('keeps APICallError details when a MastraError wraps it', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });
      const span = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent', attributes: { agentId: 'a' } });
      const apiError = new APICallError({
        message: 'Unauthorized',
        url: 'https://api.example.com/v1/chat?key=sk-live-secret',
        requestBodyValues: {},
        statusCode: 401,
      });

      span.error({
        error: new MastraError(
          {
            id: 'LLM_FAILED',
            domain: 'LLM',
            category: 'THIRD_PARTY',
            details: { modelId: 'gpt-x', responseBody: 'kept from the wrapper' },
          },
          apiError,
        ),
      });

      expect(span.errorInfo?.id).toBe('LLM_FAILED');
      // Absent API fields never overwrite wrapper details; the URL query string is dropped.
      expect(span.errorInfo?.details).toEqual({
        modelId: 'gpt-x',
        responseBody: 'kept from the wrapper',
        statusCode: 401,
        url: 'https://api.example.com/v1/chat',
        isRetryable: false,
      });
    });

    it('leaves details off a plain Error', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });
      const span = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent', attributes: { agentId: 'a' } });

      span.error({ error: new Error('boom') });

      expect(span.errorInfo).toEqual({ message: 'boom', name: 'Error', stack: expect.any(String) });
    });

    it('should prefer original cause stack when error is a MastraError wrapper', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.TOOL_CALL,
        name: 'error-tool',
        attributes: { toolId: 'failing-tool' },
      });

      const originalError = new Error('Original failure');
      const originalStack =
        'Error: Original failure\n    at userCode (/app/src/tool.ts:42:7)\n    at run (/app/src/runner.ts:10:3)';
      originalError.stack = originalStack;

      const wrappedError = new MastraError(
        {
          id: 'TOOL_ERROR',
          text: 'Tool failed',
          domain: 'TOOL',
          category: 'SYSTEM',
        },
        originalError,
      );

      span.error({ error: wrappedError });

      // errorInfo should carry the original cause's stack, not the wrapper's
      expect(span.errorInfo?.stack).toBe(originalStack);
      expect(span.errorInfo?.message).toBe('Tool failed');
      expect(span.errorInfo?.id).toBe('TOOL_ERROR');
    });

    it('should fall back to MastraError stack when there is no cause', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.TOOL_CALL,
        name: 'error-tool',
        attributes: { toolId: 'failing-tool' },
      });

      const wrappedError = new MastraError({
        id: 'TOOL_ERROR',
        text: 'Tool failed',
        domain: 'TOOL',
        category: 'SYSTEM',
      });

      span.error({ error: wrappedError });

      expect(span.errorInfo?.stack).toBe(wrappedError.stack);
    });
  });

  describe('Sampling Strategies', () => {
    it('should always sample with ALWAYS strategy', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-span',
        attributes: {},
      });

      expect(span.id).toBeValidSpanId();
      expect(testExporter.events).toHaveLength(1);
    });

    it('should never sample with NEVER strategy', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.NEVER },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-span',
        attributes: {},
      });

      expect(span.id).toBe('no-op'); // No-op span created
      expect(testExporter.events).toHaveLength(0);
    });

    it('should sample based on ratio', () => {
      // Mock Math.random to control sampling
      const mockRandom = vi.spyOn(Math, 'random');

      // Test probability = 0.5
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.RATIO, probability: 0.5 },
        exporters: [testExporter],
      });

      // First call: random = 0.3 < 0.5 -> should sample
      mockRandom.mockReturnValueOnce(0.3);
      const span1 = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-1',
        attributes: {},
      });
      expect(span1.id).toBeValidSpanId();

      // Second call: random = 0.8 > 0.5 -> should not sample
      mockRandom.mockReturnValueOnce(0.8);
      const span2 = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-2',
        attributes: {},
      });
      expect(span2.id).toBe('no-op');

      mockRandom.mockRestore();
    });

    it('accepts the string sampling type from the docs', () => {
      const mockRandom = vi.spyOn(Math, 'random');
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: 'ratio', probability: 0.5 },
        exporters: [testExporter],
      });

      expect(tracing.getConfig().sampling).toEqual({ type: SamplingStrategyType.RATIO, probability: 0.5 });

      mockRandom.mockReturnValueOnce(0.3);
      expect(tracing.startSpan({ type: SpanType.GENERIC, name: 'kept', attributes: {} }).id).toBeValidSpanId();

      mockRandom.mockReturnValueOnce(0.8);
      expect(tracing.startSpan({ type: SpanType.GENERIC, name: 'dropped', attributes: {} }).id).toBe('no-op');

      mockRandom.mockRestore();
    });

    it('should use custom sampler', () => {
      const shouldSample = (): boolean => {
        return false;
      };

      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.CUSTOM, sampler: shouldSample },
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-span',
      });

      expect(span.id).toBe('no-op'); // Custom sampler rejected
      expect(testExporter.events).toHaveLength(0);
    });

    it('should handle invalid ratio probability', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.RATIO, probability: 1.5 }, // Invalid > 1
        exporters: [testExporter],
      });

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-span',
        attributes: {},
      });

      // Should default to no sampling for invalid probability
      expect(span.id).toBe('no-op');
    });

    it('should handle parent relationships correctly in NoOp spans', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.NEVER }, // Force NoOp spans
        exporters: [testExporter],
      });

      // Create root NoOp span
      const rootSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'no-op-root',
        attributes: { agentId: 'agent-123' },
      });

      // Should be NoOp span with correct properties
      expect(rootSpan.id).toBe('no-op');
      expect(rootSpan.parent).toBeUndefined();
      expect(rootSpan.isRootSpan).toBe(true);

      // Create child NoOp span
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'no-op-child',
        attributes: { toolId: 'tool-456' },
      });

      // Child should also be NoOp with correct parent relationship
      expect(childSpan.id).toBe('no-op');
      expect(childSpan.parent).toBe(rootSpan);
      expect(childSpan.isRootSpan).toBe(false);

      // No events should be emitted for NoOp spans
      expect(testExporter.events).toHaveLength(0);
    });
  });

  describe('Exporter Behavior', () => {
    it('should handle exporter errors gracefully', async () => {
      const failingExporter: ObservabilityExporter = {
        name: 'failing-exporter',
        exportTracingEvent: vi.fn().mockRejectedValue(new Error('Export failed')),
        shutdown: vi.fn().mockResolvedValue(undefined),
      };

      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [failingExporter, testExporter], // One fails, one succeeds
      });

      tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'test-span',
        attributes: {},
      });

      // Wait for fire-and-forget async export to complete
      await Promise.resolve();

      // Should continue with other exporters despite failure
      expect(testExporter.events).toHaveLength(1);
      expect(failingExporter.exportTracingEvent).toHaveBeenCalled();
    });

    it('should shutdown all components', async () => {
      const mockExporter = {
        name: 'mock-exporter',
        exportTracingEvent: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
        shutdown: vi.fn().mockResolvedValue(undefined),
      };

      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [mockExporter],
      });

      await tracing.shutdown();

      expect(mockExporter.shutdown).toHaveBeenCalled();
    });
  });

  describe('Type Safety', () => {
    it('should enforce correct attribute types for different span types', () => {
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      // Agent attributes
      const agentSpan = tracing.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent-test',
        attributes: {
          agentId: 'agent-123',
          instructions: 'Test agent',
          maxSteps: 10,
        },
      });

      expect(agentSpan.attributes?.agentId).toBe('agent-123');

      // LLM attributes
      const llmSpan = tracing.startSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'llm-test',
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
          usage: { totalTokens: 100 },
          streaming: false,
        },
      });

      expect(llmSpan.attributes?.model).toBe('gpt-4');

      // Tool attributes
      const toolSpan = tracing.startSpan({
        type: SpanType.TOOL_CALL,
        name: 'tool-test',
        attributes: {
          toolId: 'calculator',
          success: true,
        },
      });

      expect(toolSpan.attributes?.toolId).toBe('calculator');
    });
  });

  describe('Event Spans', () => {
    let observability: ObservabilityInstance;
    let testExporter: TestExporter;

    beforeEach(() => {
      testExporter = new TestExporter();
      observability = new DefaultObservabilityInstance({
        serviceName: 'test-event-spans',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });
    });

    it('should create event spans with isEvent=true and no input', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      const eventSpan = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'llm chunk: text-delta',
        output: 'Hello world',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      // Event span should have isEvent=true
      expect(eventSpan.isEvent).toBe(true);

      // Event span should not have input (only output)
      expect(eventSpan.input).toBeUndefined();
      expect(eventSpan.output).toBe('Hello world');

      // Event span should have proper attributes
      expect(eventSpan.attributes?.chunkType).toBe('text-delta');

      // Event span should be properly linked to parent
      expect(eventSpan.parent).toBe(rootSpan);
      expect(eventSpan.traceId).toBe(rootSpan.traceId);

      rootSpan.end();
    });

    it('should emit only span_ended event on creation (no span_started)', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      // Clear events from root span creation
      testExporter.events = [];

      const eventSpan = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'llm chunk: text-delta',
        output: 'Hello',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      // Should have emitted exactly one event: span_ended
      expect(testExporter.events).toHaveLength(1);
      expect(testExporter.events[0].type).toBe(TracingEventType.SPAN_ENDED);
      expect(testExporter.events[0].exportedSpan).toStrictEqual(eventSpan.exportSpan());

      rootSpan.end();
    });

    it('should have endTime equal to startTime for event spans', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      const eventSpan = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'llm chunk: text-delta',
        output: 'Hello',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      // Event spans are point-in-time: they end at the instant they start
      expect(eventSpan.startTime).toBeDefined();
      expect(eventSpan.endTime).toEqual(eventSpan.startTime);

      rootSpan.end();
    });

    it('should never emit span_started or span_updated events for event spans', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      // Clear initial events
      testExporter.events = [];

      const eventSpan = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'llm chunk: text-delta',
        output: 'Hello',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      // Try to call update on event span (should be no-op)
      eventSpan.update({
        output: 'Updated hello',
        attributes: { chunkType: 'updated-delta' },
      });

      // Try to call end on event span (should be no-op)
      eventSpan.end({ output: 'Final hello' });

      // Should still only have the initial span_ended event
      expect(testExporter.events).toHaveLength(1);
      expect(testExporter.events[0].type).toBe(TracingEventType.SPAN_ENDED);

      // Event should not include any span_started or span_updated events
      const eventTypes = testExporter.events.map(e => e.type);
      expect(eventTypes).not.toContain(TracingEventType.SPAN_STARTED);
      expect(eventTypes).not.toContain(TracingEventType.SPAN_UPDATED);

      rootSpan.end();
    });

    it('should support all span types as event spans', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      // Test different span types as events
      const llmChunkEvent = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'llm chunk event',
        output: 'chunk data',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      const toolCallEvent = rootSpan.createEventSpan({
        type: SpanType.TOOL_CALL,
        name: 'tool call event',
        output: { result: 'success' },
        attributes: {
          toolId: 'calculator',
          success: true,
        },
      });

      const genericEvent = rootSpan.createEventSpan({
        type: SpanType.GENERIC,
        name: 'generic event',
        output: 'generic output',
        attributes: {},
      });

      // All should be event spans
      expect(llmChunkEvent.isEvent).toBe(true);
      expect(toolCallEvent.isEvent).toBe(true);
      expect(genericEvent.isEvent).toBe(true);

      // All should have proper type safety
      expect(llmChunkEvent.type).toBe(SpanType.MODEL_CHUNK);
      expect(toolCallEvent.type).toBe(SpanType.TOOL_CALL);
      expect(genericEvent.type).toBe(SpanType.GENERIC);

      rootSpan.end();
    });

    it('should maintain proper span hierarchy with event spans', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      const llmSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'llm generation',
        attributes: {
          model: 'gpt-4',
          streaming: true,
        },
      });

      const eventSpan1 = llmSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'chunk 1',
        output: 'Hello',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      const eventSpan2 = llmSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'chunk 2',
        output: ' world',
        attributes: {
          chunkType: 'text-delta',
        },
      });

      // Event spans should have llmSpan as parent
      expect(eventSpan1.parent).toBe(llmSpan);
      expect(eventSpan2.parent).toBe(llmSpan);

      // All spans should share the same traceId
      expect(eventSpan1.traceId).toBe(rootSpan.traceId);
      expect(eventSpan2.traceId).toBe(rootSpan.traceId);
      expect(llmSpan.traceId).toBe(rootSpan.traceId);

      // Event spans should not be root spans
      expect(eventSpan1.isRootSpan).toBe(false);
      expect(eventSpan2.isRootSpan).toBe(false);

      // Only rootSpan should be root
      expect(rootSpan.isRootSpan).toBe(true);
      expect(llmSpan.isRootSpan).toBe(false);

      llmSpan.end();
      rootSpan.end();
    });

    it('should handle metadata correctly in event spans', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      const eventSpan = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'llm chunk with metadata',
        output: 'Hello world',
        attributes: {
          chunkType: 'text-delta',
        },
        metadata: {
          sequenceNumber: 1,
          tokenCount: 2,
          model: 'gpt-4',
        },
      });

      // Event span should have metadata
      expect(eventSpan.metadata).toEqual({
        sequenceNumber: 1,
        tokenCount: 2,
        model: 'gpt-4',
      });

      rootSpan.end();
    });

    it('should preserve event span properties in exports', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      // Clear initial events
      testExporter.events = [];

      rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'exported event span',
        output: { text: 'Hello', chunkSize: 5 },
        attributes: {
          chunkType: 'text-delta',
          sequenceNumber: 42,
        },
        metadata: {
          model: 'gpt-4',
          temperature: 0.7,
        },
      });

      // Should have exported the event span
      expect(testExporter.events).toHaveLength(1);
      const exportedEvent = testExporter.events[0];
      const exportedSpan = exportedEvent.exportedSpan as ExportedSpan<SpanType.MODEL_CHUNK>;

      // Verify exported span properties
      expect(exportedSpan.isEvent).toBe(true);
      expect(exportedSpan.type).toBe(SpanType.MODEL_CHUNK);
      expect(exportedSpan.name).toBe('exported event span');
      expect(exportedSpan.output).toEqual({ text: 'Hello', chunkSize: 5 });
      expect(exportedSpan.input).toBeUndefined();
      expect(exportedSpan.endTime).toEqual(exportedSpan.startTime);
      expect(exportedSpan.attributes?.chunkType).toBe('text-delta');
      expect(exportedSpan.attributes?.sequenceNumber).toBe(42);
      expect(exportedSpan.metadata?.model).toBe('gpt-4');
      expect(exportedSpan.metadata?.temperature).toBe(0.7);

      rootSpan.end();
    });

    it('should handle error scenarios gracefully for event spans', () => {
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-123',
        },
      });

      // Create event span with error
      const eventSpan = rootSpan.createEventSpan({
        type: SpanType.MODEL_CHUNK,
        name: 'error event span',
        output: null,
        attributes: {
          chunkType: 'error',
        },
      });

      // Try to record error on event span (should be no-op since event spans can't be updated)
      const testError = new MastraError({
        id: 'TEST_ERROR',
        domain: 'TOOL',
        category: 'USER',
        details: { test: true },
      });

      eventSpan.error({
        error: testError,
        endSpan: false, // This should be ignored for event spans
      });

      // Event span should still be properly formed
      expect(eventSpan.isEvent).toBe(true);
      expect(eventSpan.name).toBe('error event span');

      // Error info should not be set (since events can't be updated)
      expect(eventSpan.errorInfo).toBeUndefined();

      rootSpan.end();
    });
  });

  describe('External Trace and Parent Span IDs', () => {
    it('should accept external trace ID for root spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const traceId = '0123456789abcdef0123456789abcdef';

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with external trace',
        attributes: {
          agentId: 'agent-1',
        },
        traceId,
      });

      expect(span.traceId).toBe(traceId);
      expect(span.id).toBeValidSpanId();
      expect(span.getParentSpanId()).toBeUndefined();

      span.end();
    });

    it('should accept external parent span ID for root spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const traceId = '0123456789abcdef0123456789abcdef';
      const parentSpanId = '0123456789abcdef';

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with external parent',
        attributes: {
          agentId: 'agent-1',
        },
        traceId,
        parentSpanId,
      });

      expect(span.traceId).toBe(traceId);
      expect(span.id).toBeValidSpanId();
      expect(span.getParentSpanId()).toBe(parentSpanId);

      span.end();

      // Verify it's exported correctly
      const endEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endEvent).toBeDefined();
      expect(endEvent?.exportedSpan.parentSpanId).toBe(parentSpanId);
    });

    it('should log error and generate new trace ID for invalid trace ID', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with invalid trace',
        attributes: {
          agentId: 'agent-1',
        },
        traceId: 'invalid-trace-id',
      });

      // Should log error
      expect(mockConsole.error).toHaveBeenCalledWith(expect.stringContaining('[Mastra Tracing] Invalid traceId'));

      // Should generate a new valid trace ID
      expect(span.traceId).toBeValidTraceId();
      expect(span.traceId).not.toBe('invalid-trace-id');

      span.end();
    });

    it('should log error and generate new trace ID for trace ID that is too long', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const tooLongTraceId = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0';

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with too long trace',
        attributes: {
          agentId: 'agent-1',
        },
        traceId: tooLongTraceId,
      });

      // Should log error
      expect(mockConsole.error).toHaveBeenCalledWith(expect.stringContaining('[Mastra Tracing] Invalid traceId'));

      // Should generate a new valid trace ID
      expect(span.traceId).toBeValidTraceId();
      expect(span.traceId).not.toBe(tooLongTraceId);

      span.end();
    });

    it('should log error and ignore invalid parent span ID', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const validTraceId = '0123456789abcdef0123456789abcdef';

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with invalid parent',
        attributes: {
          agentId: 'agent-1',
        },
        traceId: validTraceId,
        parentSpanId: 'invalid-span-id',
      });

      // Should log error
      expect(mockConsole.error).toHaveBeenCalledWith(expect.stringContaining('[Mastra Tracing] Invalid parentSpanId'));

      // Should use the valid trace ID
      expect(span.traceId).toBe(validTraceId);

      // Should ignore the invalid parent span ID
      expect(span.getParentSpanId()).toBeUndefined();

      span.end();
    });

    it('should log error and ignore parent span ID that is too long', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const validTraceId = '0123456789abcdef0123456789abcdef';
      const tooLongParentSpanId = '0123456789abcdef0123456789abcdef';

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with too long parent',
        attributes: {
          agentId: 'agent-1',
        },
        traceId: validTraceId,
        parentSpanId: tooLongParentSpanId,
      });

      // Should log error
      expect(mockConsole.error).toHaveBeenCalledWith(expect.stringContaining('[Mastra Tracing] Invalid parentSpanId'));

      // Should use the valid trace ID
      expect(span.traceId).toBe(validTraceId);

      // Should ignore the invalid parent span ID
      expect(span.getParentSpanId()).toBeUndefined();

      span.end();
    });

    it('should accept shorter trace and span IDs', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const shortTraceId = 'abc123'; // 6 chars
      const shortSpanId = 'def456'; // 6 chars

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent with short IDs',
        attributes: {
          agentId: 'agent-1',
        },
        traceId: shortTraceId,
        parentSpanId: shortSpanId,
      });

      expect(span.traceId).toBe(shortTraceId);
      expect(span.getParentSpanId()).toBe(shortSpanId);

      span.end();
    });

    it('should create child spans with inherited trace ID from external trace', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const traceId = 'fedcba9876543210fedcba9876543210';

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root with external trace',
        attributes: {
          agentId: 'agent-1',
        },
        traceId,
      });

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child llm call',
        attributes: {
          model: 'gpt-4',
        },
      });

      expect(rootSpan.traceId).toBe(traceId);
      expect(childSpan.traceId).toBe(traceId);
      expect(childSpan.getParentSpanId()).toBe(rootSpan.id);

      childSpan.end();
      rootSpan.end();
    });

    it('should allow parent span ID without trace ID (generates new trace)', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const parentSpanId = 'fedcba9876543210';

      const span = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: 'workflow with external parent only',
        attributes: {
          workflowId: 'workflow-1',
        },
        parentSpanId,
      });

      // Should generate a new trace ID
      expect(span.traceId).toBeValidTraceId();
      // Should use the external parent span ID
      expect(span.getParentSpanId()).toBe(parentSpanId);

      span.end();
    });

    it('should ignore external IDs when span has a parent object', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-tracing',
        name: 'test-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root span',
        attributes: {
          agentId: 'agent-1',
        },
      });

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child span',
        attributes: {
          model: 'gpt-4',
        },
      });

      // Child should use parent's trace ID, not external IDs
      expect(childSpan.traceId).toBe(rootSpan.traceId);
      expect(childSpan.getParentSpanId()).toBe(rootSpan.id);

      childSpan.end();
      rootSpan.end();
    });
  });
  describe('Exported SpanId Resolution', () => {
    it('falls back to the raw span id for spans that predate getExportedSpanId', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'info' },
      });

      // getExportedSpanId is optional on the Span interface, so a custom
      // implementation written before it existed has no such method. Dropping
      // spanId there would silently break correlation for those callers, so the
      // resolver keeps the previous behavior of using the span's own id.
      const legacySpan = { id: 'legacy-span-id', traceId: 'legacy-trace-id' } as unknown as AnySpan;

      observability.getLoggerContext(legacySpan).error('emitted from a legacy span');
      observability.getMetricsContext(legacySpan).emit('legacy_counter', 1);

      expect(testExporter.logEvents[0]!.log.spanId).toBe('legacy-span-id');
      expect(testExporter.metricEvents[0]!.metric.spanId).toBe('legacy-span-id');
    });

    it('logs emitted inside a non-exportable span should reference the nearest exportable ancestor spanId', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'info' },
        // default: includeInternalSpans is falsy, so internal spans never export
      });

      const agentSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: "agent run: 'lila'",
        attributes: { agentId: 'lila' },
      });

      // Internal workflow_step wrapper — filtered out of export
      const internalStep = agentSpan.createChildSpan({
        type: SpanType.WORKFLOW_STEP,
        name: 'internal-step',
        tracingPolicy: { internal: InternalSpans.WORKFLOW },
      });
      expect(internalStep.isInternal).toBe(true);

      observability.getLoggerContext(internalStep).error('Upstream LLM API error');

      expect(testExporter.logEvents).toHaveLength(1);
      const log = testExporter.logEvents[0]!.log;
      // Never the internal span's own id — that id never reaches exporters
      expect(log.spanId).not.toBe(internalStep.id);
      expect(log.spanId).toBe(agentSpan.id);
      expect(log.correlationContext?.spanId).toBe(agentSpan.id);
      expect(log.traceId).toBe(internalStep.traceId);

      internalStep.end();
      agentSpan.end();
    });

    it('logs emitted inside a non-exportable span with no exportable ancestor should omit spanId', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'info' },
      });

      // Root span is itself internal — nothing exportable in the chain
      const internalRoot = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: 'internal-root',
        tracingPolicy: { internal: InternalSpans.WORKFLOW },
      });
      expect(internalRoot.isInternal).toBe(true);

      observability.getLoggerContext(internalRoot).error('boom');

      expect(testExporter.logEvents).toHaveLength(1);
      const log = testExporter.logEvents[0]!.log;
      expect(log.spanId).toBeUndefined();
      expect(log.correlationContext?.spanId).toBeUndefined();

      internalRoot.end();
    });

    it('getMetricsContext inside a non-exportable span should reference the nearest exportable ancestor spanId', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const agentSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent',
        attributes: { agentId: 'a1' },
      });
      const internalStep = agentSpan.createChildSpan({
        type: SpanType.WORKFLOW_STEP,
        name: 'internal-step',
        tracingPolicy: { internal: InternalSpans.WORKFLOW },
      });
      expect(internalStep.isInternal).toBe(true);

      observability.getMetricsContext(internalStep).emit('my_counter', 1);

      expect(testExporter.metricEvents).toHaveLength(1);
      const metric = testExporter.metricEvents[0]!.metric;
      expect(metric.spanId).not.toBe(internalStep.id);
      expect(metric.spanId).toBe(agentSpan.id);

      internalStep.end();
      agentSpan.end();
    });
  });

  describe('Root span name override', () => {
    it('should replace the root span name via tracingOptions.rootSpanName', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: "workflow run: 'skill-analyze'",
        entityType: EntityType.WORKFLOW_RUN,
        entityId: 'skill-analyze',
        entityName: 'skill-analyze',
        tracingOptions: { rootSpanName: 'skill-analyze: typescript' },
      });

      expect(span.name).toBe('skill-analyze: typescript');
      expect(span.entityName).toBe('skill-analyze');
      expect(span.exportSpan().name).toBe('skill-analyze: typescript');

      span.end();
    });

    it('should keep the default name when tracingOptions.rootSpanName is empty', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: "workflow run: 'skill-analyze'",
        tracingOptions: { rootSpanName: '' },
      });

      expect(span.name).toBe("workflow run: 'skill-analyze'");

      span.end();
    });

    it('should not rename child spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: "workflow run: 'skill-analyze'",
        tracingOptions: { rootSpanName: 'skill-analyze: typescript' },
      });

      const childSpan = observability.startSpan({
        type: SpanType.WORKFLOW_STEP,
        name: "workflow step: 'analyze'",
        parent: rootSpan,
        tracingOptions: { rootSpanName: 'ignored' },
      });

      expect(childSpan.name).toBe("workflow step: 'analyze'");

      childSpan.end();
      rootSpan.end();
    });
  });

  describe('Tags Support', () => {
    it('should set tags on root spans via tracingOptions', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          tags: ['production', 'experiment-v2', 'user-request'],
        },
      });

      expect(span.tags).toEqual(['production', 'experiment-v2', 'user-request']);
      expect(span.isRootSpan).toBe(true);

      span.end();
    });

    it('should not set tags on child spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'parent-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          tags: ['root-tag'],
        },
      });

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'child-tool',
        attributes: { toolId: 'tool-1' },
      });

      // Root span should have tags
      expect(rootSpan.tags).toEqual(['root-tag']);

      // Child span should NOT have tags (even if we tried to set them via tracingOptions)
      expect(childSpan.tags).toBeUndefined();
      expect(childSpan.isRootSpan).toBe(false);

      rootSpan.end();
    });

    it('should include tags in exported root span', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: 'test-workflow',
        attributes: { workflowId: 'wf-123' },
        tracingOptions: {
          tags: ['batch-processing', 'priority-high'],
        },
      });

      // Check exported span from started event
      expect(testExporter.events).toHaveLength(1);
      const startedEvent = testExporter.events[0];
      expect(startedEvent.type).toBe(TracingEventType.SPAN_STARTED);
      expect(startedEvent.exportedSpan.tags).toEqual(['batch-processing', 'priority-high']);
      expect(startedEvent.exportedSpan.isRootSpan).toBe(true);

      span.end();

      // Check exported span from ended event
      expect(testExporter.events).toHaveLength(2);
      const endedEvent = testExporter.events[1];
      expect(endedEvent.type).toBe(TracingEventType.SPAN_ENDED);
      expect(endedEvent.exportedSpan.tags).toEqual(['batch-processing', 'priority-high']);
    });

    it('should include root tags in correlation context for root and child spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: 'root-workflow',
        attributes: { workflowId: 'wf-123' },
        tracingOptions: {
          tags: ['batch-processing', 'priority-high'],
        },
      });

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'child-tool',
        attributes: { toolId: 'tool-1' },
      });

      expect(rootSpan.getCorrelationContext().tags).toEqual(['batch-processing', 'priority-high']);
      expect(childSpan.getCorrelationContext().tags).toEqual(['batch-processing', 'priority-high']);

      childSpan.end();
      rootSpan.end();
    });

    it('getLoggerContext should emit logs with span correlation and root tags in correlationContext', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'info' },
      });

      const rootSpan = observability.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: 'root-workflow',
        attributes: { workflowId: 'wf-123' },
        tracingOptions: {
          tags: ['batch-processing', 'priority-high'],
        },
      });

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'child-tool',
        attributes: { toolId: 'tool-1' },
      });

      observability.getLoggerContext(childSpan).info('tool running', { attempt: 1 });

      expect(testExporter.logEvents).toHaveLength(1);
      expect(testExporter.logEvents[0]!.log).toMatchObject({
        traceId: childSpan.traceId,
        spanId: childSpan.id,
        message: 'tool running',
        data: { attempt: 1 },
        correlationContext: {
          entityName: childSpan.entityName,
          tags: ['batch-processing', 'priority-high'],
        },
      });

      childSpan.end();
      rootSpan.end();
    });
    it('getLoggerContext should respect logging.level config', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'warn' },
      });

      const loggerCtx = observability.getLoggerContext();
      loggerCtx.debug('should be filtered');
      loggerCtx.info('should be filtered');
      loggerCtx.warn('should pass');
      loggerCtx.error('should pass');

      expect(testExporter.logEvents).toHaveLength(2);
      expect(testExporter.logEvents.map(e => e.log.level)).toEqual(['warn', 'error']);
    });

    it('getLoggerContext should return noOp when logging.enabled is false', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { enabled: false },
      });

      const loggerCtx = observability.getLoggerContext();
      loggerCtx.debug('should not emit');
      loggerCtx.info('should not emit');
      loggerCtx.warn('should not emit');
      loggerCtx.error('should not emit');

      expect(testExporter.logEvents).toHaveLength(0);
    });

    it('getMetricsContext should emit user metrics with correlationContext only', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent-run',
        attributes: { agentId: 'agent-1' },
      });

      const modelSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'llm-call',
        attributes: {
          model: 'gpt-4o-mini',
          provider: 'openai',
        } satisfies Partial<ModelGenerationAttributes>,
      });

      observability.getMetricsContext(modelSpan).emit('user_metric', 1, { status: 'ok' });

      expect(testExporter.metricEvents).toHaveLength(1);
      expect(testExporter.metricEvents[0]!.metric).toMatchObject({
        traceId: modelSpan.traceId,
        spanId: modelSpan.id,
        name: 'user_metric',
        value: 1,
        labels: { status: 'ok' },
        correlationContext: {
          entityName: modelSpan.entityName,
        },
      });
      expect(testExporter.metricEvents[0]!.metric.costContext).toBeUndefined();
      expect(testExporter.metricEvents[0]!.metric.labels.provider).toBeUndefined();
      expect(testExporter.metricEvents[0]!.metric.labels.model).toBeUndefined();

      modelSpan.end();
      rootSpan.end();
    });

    it('should not include tags in exported child spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          tags: ['root-only-tag'],
        },
      });

      testExporter.events = []; // Clear root span events

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child-llm',
        attributes: { model: 'gpt-4' },
      });

      childSpan.end();

      // Child span exports should NOT have tags
      for (const event of testExporter.events) {
        expect(event.exportedSpan.tags).toBeUndefined();
        expect(event.exportedSpan.isRootSpan).toBe(false);
      }

      rootSpan.end();
    });

    it('should mark a run nested with nestUnderParent and drop its tags', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'judge',
        attributes: { agentId: 'judge' },
        tracingOptions: {
          traceId: '0123456789abcdef0123456789abcdef',
          parentSpanId: '0123456789abcdef',
          nestUnderParent: true,
          tags: ['judge-tag'],
        },
      });
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child-llm',
        attributes: { model: 'gpt-4' },
      });
      childSpan.end();
      rootSpan.end();

      // Every span of the run is marked, and the run's tags never reach the trace
      expect(testExporter.events.length).toBeGreaterThan(0);
      for (const event of testExporter.events) {
        expect(event.exportedSpan.nestedUnderParent).toBe(true);
        expect(event.exportedSpan.tags).toBeUndefined();
      }
      expect(rootSpan.exportSpan()?.isRootSpan).toBe(true);
      expect(rootSpan.exportSpan()?.externalParentSpanId).toBe('0123456789abcdef');
    });

    it.each([
      ['no parentSpanId', { traceId: '0123456789abcdef0123456789abcdef' }],
      ['no traceId', { parentSpanId: '0123456789abcdef' }],
      ['an invalid parentSpanId', { traceId: '0123456789abcdef0123456789abcdef', parentSpanId: 'not-a-span-id' }],
      ['an invalid traceId', { traceId: 'not-a-trace-id', parentSpanId: '0123456789abcdef' }],
    ])('should ignore nestUnderParent with %s', (_case, ids) => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: { ...ids, nestUnderParent: true, tags: ['root-tag'] },
      });
      rootSpan.end();
      consoleError.mockRestore();

      const exported = rootSpan.exportSpan();
      expect(exported?.nestedUnderParent).toBeUndefined();
      expect(exported?.tags).toEqual(['root-tag']);
    });

    it.each([
      ['a bridge that starts a new trace', true, {}],
      ['a different traceId passed to startSpan', false, { traceId: 'fedcba9876543210fedcba9876543210' }],
      ['an invalid externalParentSpanId passed to startSpan', false, { externalParentSpanId: 'not-a-span-id' }],
    ])('should ignore nestUnderParent with %s', (_case, withBridge, overrides) => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        ...(withBridge ? { bridge: createMockBridge() } : {}),
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'judge',
        attributes: { agentId: 'judge' },
        tracingOptions: {
          traceId: '0123456789abcdef0123456789abcdef',
          parentSpanId: '0123456789abcdef',
          nestUnderParent: true,
          tags: ['judge-tag'],
        },
        ...overrides,
      });
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'child-llm',
        attributes: { model: 'gpt-4' },
      });
      childSpan.end();
      rootSpan.end();
      consoleError.mockRestore();

      // The run is not under the requested parent, so it keeps its tags and no span is marked
      expect(rootSpan.exportSpan()?.tags).toEqual(['judge-tag']);
      expect(rootSpan.exportSpan()?.nestedUnderParent).toBeUndefined();
      expect(childSpan.exportSpan()?.nestedUnderParent).toBeUndefined();
    });

    it('should not mark runs with a parentSpanId as nested by default', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'root-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          traceId: '0123456789abcdef0123456789abcdef',
          parentSpanId: '0123456789abcdef',
          tags: ['root-tag'],
        },
      });
      rootSpan.end();

      const exported = rootSpan.exportSpan();
      expect(exported?.nestedUnderParent).toBeUndefined();
      expect(exported?.tags).toEqual(['root-tag']);
    });

    it('should handle empty tags array', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          tags: [],
        },
      });

      // Empty array should result in undefined tags (not empty array)
      expect(span.tags).toBeUndefined();

      span.end();

      // Exported span should not have tags property when empty
      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.tags).toBeUndefined();
    });

    it('should handle undefined tags', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          // No tags specified
        },
      });

      expect(span.tags).toBeUndefined();

      span.end();
    });

    it('should handle tags with tracingOptions metadata', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          tags: ['test-tag', 'another-tag'],
          metadata: { customField: 'custom-value' },
        },
      });

      // Both tags and metadata should be set
      expect(span.tags).toEqual(['test-tag', 'another-tag']);
      expect(span.metadata).toEqual({ customField: 'custom-value' });

      span.end();
    });

    it('does not let undefined tracingOptions metadata erase span metadata', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        metadata: { threadId: 'thread-explicit', runId: 'run-1' },
        tracingOptions: {
          metadata: { threadId: undefined, experiment: 'v2' },
        },
      });

      // A key tracingOptions.metadata merely names with undefined must not
      // erase the span's own value; defined keys still take precedence.
      expect(span.metadata).toEqual({
        threadId: 'thread-explicit',
        runId: 'run-1',
        experiment: 'v2',
      });

      span.end();
    });

    it('contains metadata whose ownKeys reflection throws instead of failing span creation', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const hostileMetadata = new Proxy(
        { tenantId: 'tenant-1' },
        {
          ownKeys() {
            throw new Error('ownKeys failed');
          },
        },
      );

      expect(() =>
        observability.startSpan({
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: { agentId: 'agent-1' },
          metadata: hostileMetadata as Record<string, any>,
        }),
      ).not.toThrow();
    });

    it('should preserve tags across span lifecycle', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          tags: ['lifecycle-test'],
        },
      });

      // Tags should be present after start
      expect(span.tags).toEqual(['lifecycle-test']);

      // Update the span
      span.update({ output: { result: 'updated' } });

      // Tags should still be present
      expect(span.tags).toEqual(['lifecycle-test']);

      // Check the updated event
      const updateEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_UPDATED);
      expect(updateEvent?.exportedSpan.tags).toEqual(['lifecycle-test']);

      span.end();

      // Tags should be in ended event
      const endEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endEvent?.exportedSpan.tags).toEqual(['lifecycle-test']);
    });
  });

  describe('TraceState and metadata extraction from RequestContext', () => {
    it('should extract metadata from RequestContext using configured keys', () => {
      // Create tracing with configured metadata keys
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId', 'environment'],
        exporters: [testExporter],
      });

      // Create request context with test data
      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      requestContext.set('environment', 'production');
      requestContext.set('otherData', 'not-extracted');

      // Start span with request context
      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
      });

      // Verify metadata was extracted
      expect(span.metadata).toEqual({
        userId: 'user-123',
        environment: 'production',
      });

      span.end();
    });

    it('should merge configured keys with per-request keys', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId', 'environment'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      requestContext.set('environment', 'production');
      requestContext.set('experimentId', 'exp-789');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
        tracingOptions: {
          requestContextKeys: ['experimentId'],
        },
      });

      // Verify both configured and per-request keys were extracted
      expect(span.metadata).toEqual({
        userId: 'user-123',
        environment: 'production',
        experimentId: 'exp-789',
      });

      span.end();
    });

    it('should support nested value extraction using dot notation', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['user.id', 'session.data.experimentId'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'user-456', name: 'Test User' });
      requestContext.set('session', { data: { experimentId: 'exp-999' } });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
      });

      // Verify nested values were extracted
      expect(span.metadata).toEqual({
        user: { id: 'user-456' },
        session: { data: { experimentId: 'exp-999' } },
      });

      span.end();
    });

    it('should inherit TraceState in child spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      requestContext.set('toolData', 'tool-specific');

      // Create root span
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
      });

      // Create child span - should inherit TraceState
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'tool-call',
        attributes: {
          toolId: 'tool-1',
        },
      });

      // Verify TraceState was inherited
      expect(childSpan.traceState).toEqual(rootSpan.traceState);
      expect(childSpan.traceState?.requestContextKeys).toEqual(['userId']);

      rootSpan.end();
    });

    it('should extract metadata in child spans when requestContext is passed', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId', 'sessionId'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      requestContext.set('sessionId', 'session-456');
      requestContext.set('requestId', 'request-789');

      // Create root span with RequestContext
      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
      });

      // Root span should have extracted metadata
      expect(rootSpan.metadata).toEqual({
        userId: 'user-123',
        sessionId: 'session-456',
      });

      // Create child span WITH requestContext passed
      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'tool-call',
        attributes: {
          toolId: 'tool-1',
        },
        requestContext, // Pass RequestContext to child
      });

      // Child span should also have extracted metadata
      expect(childSpan.metadata).toEqual({
        userId: 'user-123',
        sessionId: 'session-456',
      });
      expect(childSpan.traceState).toEqual(rootSpan.traceState);

      // Create another child WITHOUT requestContext
      const childSpanNoContext = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'llm-call',
        attributes: {
          model: 'gpt-4',
        },
      });

      // This child should inherit metadata from parent (even without requestContext)
      expect(childSpanNoContext.metadata).toEqual({
        userId: 'user-123',
        sessionId: 'session-456',
      });
      expect(childSpanNoContext.traceState).toEqual(rootSpan.traceState);

      rootSpan.end();
    });

    it('should prioritize explicit metadata over extracted metadata', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-from-context');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
        metadata: {
          userId: 'user-explicit',
          customField: 'custom-value',
        },
      });

      // Verify explicit metadata takes precedence
      expect(span.metadata).toEqual({
        userId: 'user-explicit',
        customField: 'custom-value',
      });

      span.end();
    });

    it('should handle missing RequestContext gracefully', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId'],
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        // No requestContext provided
      });

      // Should not have metadata from RequestContext
      expect(span.metadata).toBeUndefined();

      span.end();
    });

    it('should skip undefined values in RequestContext', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['userId', 'missingKey'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      // missingKey is not set

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        requestContext,
      });

      // Should only include userId
      expect(span.metadata).toEqual({
        userId: 'user-123',
      });

      span.end();
    });

    it('should fall back to the RequestContext value when explicit metadata sets the key to undefined', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['threadId', 'userId'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('threadId', 'thread-123');
      requestContext.set('userId', 'user-456');

      // Mirrors the agent run span, which always names threadId in its
      // metadata even when no thread is resolved.
      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        metadata: {
          runId: 'run-789',
          threadId: undefined,
        },
        requestContext,
      });

      expect(span.metadata).toEqual({
        threadId: 'thread-123',
        userId: 'user-456',
        runId: 'run-789',
      });

      span.end();
    });

    it('should keep explicit metadata precedence when the value is defined', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        requestContextKeys: ['threadId'],
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('threadId', 'thread-from-context');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {
          agentId: 'agent-1',
        },
        metadata: {
          threadId: 'thread-explicit',
        },
        requestContext,
      });

      expect(span.metadata).toEqual({
        threadId: 'thread-explicit',
      });

      span.end();
    });
  });

  describe('RequestContext Snapshot on Spans', () => {
    it('should store serialized requestContext on root span', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      requestContext.set('tenantId', 'tenant-456');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });

      expect(span.requestContext).toEqual({
        userId: 'user-123',
        tenantId: 'tenant-456',
      });

      span.end();
    });

    it('should serialize requestContext once using its span serialization contract', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      const serializeSpy = vi
        .spyOn(requestContext, 'serializeForSpan')
        .mockReturnValue({ userId: 'user-123', privateConfig: '[object]' });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        requestContext,
      });

      expect(serializeSpy).toHaveBeenCalledOnce();
      expect(span.requestContext).toEqual({
        userId: 'user-123',
        privateConfig: '[object]',
      });
      expect(span.attributes).toEqual({ agentId: 'agent-1' });

      span.end();
    });

    it('should include requestContext in exported span', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });

      const exported = span.exportSpan();
      expect(exported?.requestContext).toEqual({
        userId: 'user-123',
      });

      span.end();
    });

    it('should not export reserved Mastra keys, while keeping full detail for user values', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      class FakeSlackAdapter {
        appToken = 'xapp-FAKE-SLACK-TOKEN';
        socketForwardingSecret = 'FAKE-FORWARDING-SECRET';
      }
      class FakeTelegramAdapter {
        staticBotToken = '123456789:FAKE-TELEGRAM-TOKEN';
        chat = { adapters: { slack: new FakeSlackAdapter() } };
      }
      class FakeMemory {
        connectionString = 'postgres://user:FAKE-DB-PASSWORD@db/mastra';
      }
      class FakeWorkspace {
        id = 'ws-1';
        config = { sandboxApiKey: 'FAKE-SANDBOX-KEY' };
        serializeForSpan() {
          return { id: this.id };
        }
      }
      class UserProfile {
        name = 'Ada';
        plan = 'pro';
      }

      const requestContext = new RequestContext();
      // Shapes core sets on channel, delegated, and agent-controller runs.
      requestContext.set('__mastra_chat_channel_render', {
        adapter: new FakeTelegramAdapter(),
        chatThread: { id: 'thread-1' },
        platform: 'telegram',
      });
      requestContext.set('mastra__inheritedMemory', { agentId: 'sub-agent', memory: new FakeMemory() });
      requestContext.set('mastra__authToken', 'FAKE-AUTH-TOKEN');
      requestContext.set('controller', { controllerId: 'ctrl-1', workspace: new FakeWorkspace() });
      // A user value wrapping a class instance stays fully visible.
      requestContext.set('user', { id: 'user-123', profile: new UserProfile() });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });
      span.end();

      const exported = testExporter.events.at(-1)!.exportedSpan.requestContext;
      expect(exported).toEqual({
        controller: { controllerId: 'ctrl-1', workspace: { id: 'ws-1' } },
        user: { id: 'user-123', profile: { name: 'Ada', plan: 'pro' } },
      });
      const serialized = JSON.stringify(exported);
      for (const secret of [
        'FAKE-TELEGRAM-TOKEN',
        'xapp-FAKE-SLACK-TOKEN',
        'FAKE-FORWARDING-SECRET',
        'FAKE-DB-PASSWORD',
        'FAKE-AUTH-TOKEN',
        'FAKE-SANDBOX-KEY',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    });

    it('should store requestContext on child spans when passed', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });

      // Mutate requestContext before creating child
      requestContext.set('stepData', 'step-specific');

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'tool-call',
        attributes: {},
        requestContext,
      });

      // Child should capture the mutated state
      expect(childSpan.requestContext).toEqual({
        userId: 'user-123',
        stepData: 'step-specific',
      });

      // Root should still have the original snapshot
      expect(rootSpan.requestContext).toEqual({
        userId: 'user-123',
      });

      rootSpan.end();
    });

    it('should not include requestContext on child spans when not passed', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: 'llm-call',
        attributes: {},
        // No requestContext passed
      });

      expect(childSpan.requestContext).toBeUndefined();

      rootSpan.end();
    });

    it('should not include requestContext when empty', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      // Empty requestContext

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });

      expect(span.requestContext).toBeUndefined();

      span.end();
    });

    it('should preserve nested requestContext values by walking them through deepClean', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const requestContext = new RequestContext();
      requestContext.set('userId', 'user-123');
      requestContext.set('callback', () => {});
      requestContext.set('nested', { data: 'value' });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: {},
        requestContext,
      });

      // Plain objects are handed to deepClean and walked (nested data stays
      // visible in the trace); functions and other non-plain types are
      // collapsed by serializeForSpan rather than walked.
      expect(span.requestContext).toEqual({
        userId: 'user-123',
        callback: '[function]',
        nested: { data: 'value' },
      });

      span.end();
    });
  });

  describe('hideInput/hideOutput Support', () => {
    it('should hide input from exported spans when hideInput is true', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        input: { sensitiveData: 'secret-value' },
        tracingOptions: {
          hideInput: true,
        },
      });

      // Input should be stored on the span itself
      expect(span.input).toEqual({ sensitiveData: 'secret-value' });

      // But exported span should have input hidden
      const startedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_STARTED);
      expect(startedEvent?.exportedSpan.input).toBeUndefined();

      span.end({ output: { result: 'success' } });

      // Ended event should also have input hidden
      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.input).toBeUndefined();
      // Output should still be present since hideOutput is not set
      expect(endedEvent?.exportedSpan.output).toEqual({ result: 'success' });
    });

    it('should hide output from exported spans when hideOutput is true', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        input: { query: 'test query' },
        tracingOptions: {
          hideOutput: true,
        },
      });

      // Input should be present in exported span
      const startedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_STARTED);
      expect(startedEvent?.exportedSpan.input).toEqual({ query: 'test query' });

      span.end({ output: { sensitiveResult: 'secret-result' } });

      // Output should be stored on the span itself
      expect(span.output).toEqual({ sensitiveResult: 'secret-result' });

      // Ended event should have output hidden
      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.output).toBeUndefined();
      // Input should still be present since hideInput is not set
      expect(endedEvent?.exportedSpan.input).toEqual({ query: 'test query' });
    });

    it('should hide both input and output when both options are true', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        input: { sensitiveInput: 'secret-input' },
        tracingOptions: {
          hideInput: true,
          hideOutput: true,
        },
      });

      span.end({ output: { sensitiveOutput: 'secret-output' } });

      // Both input and output should be hidden in exported span
      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.input).toBeUndefined();
      expect(endedEvent?.exportedSpan.output).toBeUndefined();
    });

    it('should inherit hideInput/hideOutput in child spans via TraceState', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const rootSpan = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'parent-agent',
        attributes: { agentId: 'agent-1' },
        input: { parentInput: 'parent-secret' },
        tracingOptions: {
          hideInput: true,
          hideOutput: true,
        },
      });

      // Verify TraceState has hideInput/hideOutput
      expect(rootSpan.traceState?.hideInput).toBe(true);
      expect(rootSpan.traceState?.hideOutput).toBe(true);

      testExporter.events = []; // Clear root span events

      const childSpan = rootSpan.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'child-tool',
        attributes: { toolId: 'tool-1' },
        input: { childInput: 'child-secret' },
      });

      // Child span should inherit TraceState
      expect(childSpan.traceState?.hideInput).toBe(true);
      expect(childSpan.traceState?.hideOutput).toBe(true);

      childSpan.end({ output: { childOutput: 'child-result' } });

      // Child span exports should also have input/output hidden
      const startedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_STARTED);
      expect(startedEvent?.exportedSpan.input).toBeUndefined();

      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.input).toBeUndefined();
      expect(endedEvent?.exportedSpan.output).toBeUndefined();

      rootSpan.end();
    });

    it('should not hide input/output when options are false or not set', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        input: { normalInput: 'visible-input' },
        tracingOptions: {
          hideInput: false,
          hideOutput: false,
        },
      });

      span.end({ output: { normalOutput: 'visible-output' } });

      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.input).toEqual({ normalInput: 'visible-input' });
      expect(endedEvent?.exportedSpan.output).toEqual({ normalOutput: 'visible-output' });
    });

    it('should work with hideInput/hideOutput combined with other tracingOptions', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        input: { sensitiveInput: 'secret' },
        tracingOptions: {
          hideInput: true,
          tags: ['test-tag', 'sensitive-operation'],
          metadata: { operationType: 'secret-operation' },
        },
      });

      span.end({ output: { result: 'success' } });

      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      // Input should be hidden
      expect(endedEvent?.exportedSpan.input).toBeUndefined();
      // Output should still be present
      expect(endedEvent?.exportedSpan.output).toEqual({ result: 'success' });
      // Tags and metadata should work normally
      expect(endedEvent?.exportedSpan.tags).toEqual(['test-tag', 'sensitive-operation']);
      expect(endedEvent?.exportedSpan.metadata).toEqual({ operationType: 'secret-operation' });
    });

    it('should handle hideInput/hideOutput in updated spans', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        input: { initialInput: 'secret' },
        tracingOptions: {
          hideInput: true,
          hideOutput: true,
        },
      });

      testExporter.events = [];

      // Update the span
      span.update({
        input: { updatedInput: 'new-secret' },
        output: { intermediateOutput: 'partial-result' },
      });

      // Updated event should have input/output hidden
      const updateEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_UPDATED);
      expect(updateEvent?.exportedSpan.input).toBeUndefined();
      expect(updateEvent?.exportedSpan.output).toBeUndefined();

      span.end();
    });
  });

  describe('Mastra environment fallback', () => {
    it('injects the Mastra-pushed environment into root-span metadata so it persists on the SpanRecord', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
      });

      expect(span.metadata).toMatchObject({ environment: 'production' });
      expect(span.getCorrelationContext().environment).toBe('production');

      span.end();

      const endedEvent = testExporter.events.find(e => e.type === TracingEventType.SPAN_ENDED);
      expect(endedEvent?.exportedSpan.metadata).toMatchObject({ environment: 'production' });
    });

    it('injects the Mastra-pushed environment without reading metadata getters', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });
      const metadata: Record<string, unknown> = {
        tenantId: 'tenant-1',
      };

      Object.defineProperty(metadata, 'computed', {
        enumerable: true,
        get() {
          throw new Error('computed metadata getter failed');
        },
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: { metadata },
      });

      expect(span.metadata).toEqual({
        tenantId: 'tenant-1',
        computed: '[computed metadata getter failed]',
        environment: 'production',
      });
      expect(span.getCorrelationContext().environment).toBe('production');
    });

    it('preserves non-plain metadata instead of replacing it with the injected environment', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      class SpanMetadata {
        tenantId = 'tenant-1';
        region = 'us-east-1';
      }

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: { metadata: new SpanMetadata() },
      });

      // The class-instance metadata must not be discarded in favor of
      // `{ environment: 'production' }`; user fields are retained.
      expect(span.metadata).toMatchObject({
        tenantId: 'tenant-1',
        region: 'us-east-1',
      });

      span.end();
    });

    it('lets per-span metadata.environment override the Mastra-pushed environment', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
        tracingOptions: {
          metadata: { environment: 'staging' },
        },
      });

      expect(span.metadata).toMatchObject({ environment: 'staging' });
      expect(span.getCorrelationContext().environment).toBe('staging');

      span.end();
    });

    it('leaves environment undefined when neither metadata nor Mastra environment is set', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'agent-1' },
      });

      expect(span.metadata?.environment).toBeUndefined();
      expect(span.getCorrelationContext().environment).toBeUndefined();

      span.end();
    });

    it('child spans inherit the Mastra environment through parent metadata propagation', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('staging');

      const parent = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'parent',
        attributes: { agentId: 'agent-1' },
      });

      const child = parent.createChildSpan({
        type: SpanType.TOOL_CALL,
        name: 'child',
        attributes: { toolId: 'tool-1', toolType: 'function' },
      });

      expect(child.metadata).toMatchObject({ environment: 'staging' });
      expect(child.getCorrelationContext().environment).toBe('staging');

      child.end();
      parent.end();
    });

    it('attaches environment to log events emitted via getLoggerContext', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'info' },
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent',
        attributes: { agentId: 'agent-1' },
      });

      observability.getLoggerContext(span).info('hello');

      expect(testExporter.logEvents).toHaveLength(1);
      expect(testExporter.logEvents[0]!.log.correlationContext?.environment).toBe('production');

      span.end();
    });

    it('attaches environment to metric events emitted via getMetricsContext', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent',
        attributes: { agentId: 'agent-1' },
      });

      observability.getMetricsContext(span).emit('user_metric', 1, { status: 'ok' });

      expect(testExporter.metricEvents.length).toBeGreaterThanOrEqual(1);
      const userMetric = testExporter.metricEvents.find(e => e.metric.name === 'user_metric');
      expect(userMetric?.metric.correlationContext?.environment).toBe('production');

      span.end();
    });

    it('attaches environment and serviceName to log events emitted without a span', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
        logging: { level: 'info' },
      });

      observability.__setMastraEnvironment('production');

      observability.getLoggerContext().info('span-less log');

      expect(testExporter.logEvents).toHaveLength(1);
      expect(testExporter.logEvents[0]!.log.correlationContext?.environment).toBe('production');
      expect(testExporter.logEvents[0]!.log.correlationContext?.serviceName).toBe('test-service');
    });

    it('attaches environment and serviceName to metric events emitted without a span', () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('production');

      observability.getMetricsContext().emit('user_metric', 1, { status: 'ok' });

      const userMetric = testExporter.metricEvents.find(e => e.metric.name === 'user_metric');
      expect(userMetric?.metric.correlationContext?.environment).toBe('production');
      expect(userMetric?.metric.correlationContext?.serviceName).toBe('test-service');
    });

    it('attaches environment to score events when correlationContext comes from a live span', async () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent',
        attributes: { agentId: 'agent-1' },
      });

      const { buildScoreEvent } = await import('./recorded');
      const event = buildScoreEvent({
        traceId: span.traceId,
        spanId: span.id,
        correlationContext: span.getCorrelationContext(),
        score: { scorerId: 'test-scorer', score: 1 },
      });

      expect(event.score.correlationContext?.environment).toBe('production');

      span.end();
    });

    it('attaches environment to feedback events when correlationContext comes from a live span', async () => {
      const observability = new DefaultObservabilityInstance({
        serviceName: 'test-service',
        name: 'test',
        exporters: [testExporter],
      });

      observability.__setMastraEnvironment('production');

      const span = observability.startSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent',
        attributes: { agentId: 'agent-1' },
      });

      const { buildFeedbackEvent } = await import('./recorded');
      const event = buildFeedbackEvent({
        traceId: span.traceId,
        spanId: span.id,
        correlationContext: span.getCorrelationContext(),
        feedback: { feedbackType: 'thumbs', value: 'up' },
      });

      expect(event.feedback.correlationContext?.environment).toBe('production');

      span.end();
    });

    it('forwards scorerName and targetEntityType from ScoreInput onto the ExportedScore', async () => {
      const { buildScoreEvent } = await import('./recorded');
      const event = buildScoreEvent({
        traceId: 'trace-1',
        spanId: 'span-1',
        score: {
          scorerId: 'accuracy',
          scorerName: 'Accuracy Scorer',
          score: 0.9,
          targetEntityType: 'agent' as any,
        },
      });

      expect(event.score.scorerName).toBe('Accuracy Scorer');
      expect(event.score.targetEntityType).toBe('agent');
    });
  });
});
