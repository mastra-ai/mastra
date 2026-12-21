/**
 * Braintrust Exporter Tests
 *
 * These tests focus on Braintrust-specific functionality:
 * - Braintrust client interactions
 * - Mapping logic (spans -> Braintrust spans with correct types)
 * - Event handling as zero-duration spans
 * - Type-specific metadata extraction
 * - Braintrust-specific error handling
 */

import type {
  TracingEvent,
  AnyExportedSpan,
  ModelGenerationAttributes,
  ToolCallAttributes,
} from '@mastra/core/observability';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { initLogger, currentSpan, _exportsForTestingOnly } from 'braintrust';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BraintrustExporter } from './tracing';
import type { BraintrustExporterConfig, BraintrustLogger, BraintrustSpan } from './tracing';

// Mock Braintrust initLogger function (must be at the top level)
vi.mock('braintrust');

class TestBraintrustExporter extends BraintrustExporter {
  _getTraceData(traceId: string) {
    return this.getTraceData({ traceId, method: 'test' });
  }

  get _traceMapSize(): number {
    return this.traceMapSize();
  }

  get _isDisabled(): boolean {
    return this.isDisabled;
  }
}

describe('BraintrustExporter', () => {
  // Mock objects
  let mockSpan: any;
  let mockLogger: any;
  let mockInitLogger: any;

  let exporter: TestBraintrustExporter;
  let config: BraintrustExporterConfig;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();

    // Set up mocks
    mockSpan = {
      id: 'mockSpan',
      startSpan: vi.fn(),
      log: vi.fn(),
      end: vi.fn(),
    };

    // Set up circular reference for nested spans
    mockSpan.startSpan.mockReturnValue(mockSpan);

    mockLogger = {
      id: 'mockLogger',
      startSpan: vi.fn().mockReturnValue(mockSpan),
      logFeedback: vi.fn(),
    };

    mockInitLogger = vi.mocked(initLogger);
    mockInitLogger.mockResolvedValue(mockLogger);

    config = {
      apiKey: 'test-api-key',
      endpoint: 'https://test-braintrust.com',
      logLevel: 'debug',
      tuningParameters: {
        debug: true,
      },
      // Short cleanup delay for faster tests
      traceCleanupDelayMs: 10,
    };

    exporter = new TestBraintrustExporter(config);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Initialization', () => {
    it('should initialize with correct configuration', () => {
      expect(exporter.name).toBe('braintrust');
    });

    it('should disable exporter when apiKey is missing', async () => {
      // Save and clear env var to ensure exporter is truly disabled
      const originalApiKey = process.env.BRAINTRUST_API_KEY;
      delete process.env.BRAINTRUST_API_KEY;

      try {
        const invalidConfig = {
          // Missing apiKey
          endpoint: 'https://test.com',
        };

        const disabledExporter = new TestBraintrustExporter(invalidConfig);

        // Should be disabled when apiKey is missing
        expect(disabledExporter._isDisabled).toBe(true);

        // Should not create spans when disabled
        const rootSpan = createMockSpan({
          id: 'test-span',
          name: 'test',
          type: SpanType.GENERIC,
          isRoot: true,
          attributes: {},
        });

        await disabledExporter.exportTracingEvent({
          type: TracingEventType.SPAN_STARTED,
          exportedSpan: rootSpan,
        });

        expect(mockInitLogger).not.toHaveBeenCalled();
      } finally {
        // Restore env var safely (avoid setting to string "undefined")
        if (originalApiKey !== undefined) process.env.BRAINTRUST_API_KEY = originalApiKey;
      }
    });
  });

  describe('Logger Creation', () => {
    it('should create Braintrust logger for root spans', async () => {
      const traceId = 'trace-id';

      const rootSpan = createMockSpan({
        id: 'root-span-id',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {
          agentId: 'agent-123',
          instructions: 'Test agent',
        },
        metadata: { userId: 'user-456', sessionId: 'session-789' },
        traceId,
      });

      const event: TracingEvent = {
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      };

      await exporter.exportTracingEvent(event);

      // Should create Braintrust logger with correct parameters
      expect(mockInitLogger).toHaveBeenCalledWith({
        projectName: 'mastra-tracing',
        apiKey: 'test-api-key',
        appUrl: 'https://test-braintrust.com',
        debug: true,
      });

      // Should create Braintrust span with correct type and payload
      // Data properties (metadata, input, output, etc.) are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith({
        spanId: 'root-span-id',
        name: 'root-agent',
        type: 'task', // Default span type mapping for AGENT_RUN
        // Roots pin rootSpanId to the Mastra trace ID with no span parents
        parentSpanIds: { parentSpanIds: [], rootSpanId: traceId },
        startTime: rootSpan.startTime.getTime() / 1000,
        event: {
          id: 'root-span-id', // Row ID for logFeedback() compatibility
          metadata: {
            spanType: 'agent_run',
            agentId: 'agent-123',
            instructions: 'Test agent',
            userId: 'user-456',
            sessionId: 'session-789',
            'mastra-trace-id': 'trace-id',
          },
        },
      });
    });

    it('keeps timeToFirstTokenMs out of metadata on non-LLM spans', async () => {
      const rootSpan = createMockSpan({
        id: 'root-span-id',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: { agentId: 'agent-123', timeToFirstTokenMs: 42 } as any,
      });

      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: rootSpan });

      const { event } = mockLogger.startSpan.mock.calls.at(-1)![0];
      expect(event.metadata).toMatchObject({ agentId: 'agent-123' });
      expect(event.metadata).not.toHaveProperty('timeToFirstTokenMs');
    });

    it('should handle logger initialization failure', async () => {
      const error = new Error('Init failed');
      mockInitLogger.mockRejectedValue(error);

      // Spy on the internal logger to verify error logging
      const loggerErrorSpy = vi.spyOn((exporter as any).logger, 'error');

      const rootSpan = createMockSpan({
        id: 'root-span-error',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      expect(mockInitLogger).toHaveBeenCalled();
      expect(loggerErrorSpy).toHaveBeenCalledWith('Braintrust exporter: Failed to initialize logger', {
        error,
      });

      // Should be disabled after failure
      expect(exporter._isDisabled).toBe(true);
    });

    it('should not create logger for child spans', async () => {
      // First create root span
      const traceId = 'trace-id';
      const rootSpan = createMockSpan({
        id: 'root-span-id',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
        traceId,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      vi.clearAllMocks();

      // Then create child span
      const childSpan = createMockSpan({
        id: 'child-span-id',
        name: 'child-tool',
        type: SpanType.TOOL_CALL,
        isRoot: false,
        attributes: { toolId: 'calculator' },
        traceId,
      });
      childSpan.parentSpanId = rootSpan.id;

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: childSpan,
      });

      // Should not create new logger for child spans
      expect(mockInitLogger).not.toHaveBeenCalled();

      // Should create child span on parent span
      // The startSpan() chain handles parent-child relationships automatically
      // Data properties are passed via the event parameter
      expect(mockSpan.startSpan).toHaveBeenCalledWith({
        spanId: 'child-span-id',
        name: 'child-tool',
        type: 'tool', // TOOL_CALL maps to 'tool'
        startTime: childSpan.startTime.getTime() / 1000,
        event: {
          id: 'child-span-id', // Row ID for logFeedback() compatibility
          metadata: {
            spanType: 'tool_call',
            toolId: 'calculator',
            'mastra-trace-id': traceId,
          },
        },
      });
    });

    it('should reuse existing trace when multiple root spans share the same traceId', async () => {
      const sharedTraceId = 'shared-trace-123';

      // First root span (e.g., first agent.stream call)
      const firstRootSpan = createMockSpan({
        id: 'root-span-1',
        name: 'agent-call-1',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {
          agentId: 'agent-123',
          instructions: 'Test agent',
        },
        metadata: { userId: 'user-456', sessionId: 'session-789' },
      });
      firstRootSpan.traceId = sharedTraceId;

      // Child span of first root
      const firstChildSpan = createMockSpan({
        id: 'child-span-1',
        name: 'tool-call-1',
        type: SpanType.TOOL_CALL,
        isRoot: false,
        attributes: { toolId: 'calculator' },
      });
      firstChildSpan.traceId = sharedTraceId;
      firstChildSpan.parentSpanId = 'root-span-1';

      // Second root span with same traceId (e.g., second agent.stream call after client-side tool)
      const secondRootSpan = createMockSpan({
        id: 'root-span-2',
        name: 'agent-call-2',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {
          agentId: 'agent-123',
          instructions: 'Test agent',
        },
        metadata: { userId: 'user-456', sessionId: 'session-789' },
      });
      secondRootSpan.traceId = sharedTraceId;

      // Child span of second root
      const secondChildSpan = createMockSpan({
        id: 'child-span-2',
        name: 'tool-call-2',
        type: SpanType.TOOL_CALL,
        isRoot: false,
        attributes: { toolId: 'search' },
      });
      secondChildSpan.traceId = sharedTraceId;
      secondChildSpan.parentSpanId = 'root-span-2';

      // Process all spans
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: firstRootSpan,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: firstChildSpan,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: secondRootSpan,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: secondChildSpan,
      });

      // Should create logger only once (for the shared traceId)
      expect(mockInitLogger).toHaveBeenCalledTimes(1);

      // Access internal traceMap to verify trace data is shared
      const traceData = exporter._getTraceData(sharedTraceId);
      expect(traceData).toBeDefined();

      // All four spans should be tracked in the same trace
      expect(traceData.hasSpan({ spanId: 'root-span-1' })).toBe(true);
      expect(traceData.hasSpan({ spanId: 'child-span-1' })).toBe(true);
      expect(traceData.hasSpan({ spanId: 'root-span-2' })).toBe(true);
      expect(traceData.hasSpan({ spanId: 'child-span-2' })).toBe(true);

      // All four spans should be active
      expect(traceData.isActiveSpan({ spanId: 'root-span-1' })).toBe(true);
      expect(traceData.isActiveSpan({ spanId: 'child-span-1' })).toBe(true);
      expect(traceData.isActiveSpan({ spanId: 'root-span-2' })).toBe(true);
      expect(traceData.isActiveSpan({ spanId: 'child-span-2' })).toBe(true);
    });
  });

  describe('Spans rebuilt from another process', () => {
    it('links the children of a rebuilt root to its row in the Mastra trace', async () => {
      const traceId = 'trace-from-other-process';
      const root = createMockSpan({
        id: 'root-span-id',
        name: 'workflow run',
        type: SpanType.WORKFLOW_RUN,
        isRoot: true,
        attributes: {},
        traceId,
      });
      const child = createMockSpan({
        id: 'child-span-id',
        name: 'workflow step',
        type: SpanType.WORKFLOW_STEP,
        isRoot: false,
        attributes: {},
        traceId,
        parentSpanId: 'root-span-id',
      });

      await exporter.onSpanRebuilt(root);
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: child });

      // The other process logged the root's row: only the child starts here, linked to the root by id
      expect(mockLogger.startSpan).toHaveBeenCalledTimes(1);
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          spanId: 'child-span-id',
          parentSpanIds: { spanId: 'root-span-id', rootSpanId: traceId },
        }),
      );
    });
  });

  describe('Span Type Mappings', () => {
    it('should map MODEL_GENERATION to "llm" type', async () => {
      const llmSpan = createMockSpan({
        id: 'llm-span',
        name: 'gpt-4-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'llm',
        }),
      );
    });

    it('should map MODEL_CHUNK to "task" type', async () => {
      const chunkSpan = createMockSpan({
        id: 'chunk-span',
        name: 'llm-chunk',
        type: SpanType.MODEL_CHUNK,
        isRoot: true,
        attributes: { chunkType: 'text-delta' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: chunkSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'task',
        }),
      );
    });

    it('should map TOOL_CALL to "tool" type', async () => {
      const toolSpan = createMockSpan({
        id: 'tool-span',
        name: 'calculator',
        type: SpanType.TOOL_CALL,
        isRoot: true,
        attributes: { toolId: 'calc' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: toolSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool',
        }),
      );
    });

    it('should map MCP_TOOL_CALL to "tool" type', async () => {
      const mcpSpan = createMockSpan({
        id: 'mcp-span',
        name: 'mcp-tool',
        type: SpanType.MCP_TOOL_CALL,
        isRoot: true,
        attributes: { toolId: 'file-reader', mcpServer: 'fs-server' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: mcpSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool',
        }),
      );
    });

    it('should map WORKFLOW_CONDITIONAL_EVAL to "function" type', async () => {
      const condSpan = createMockSpan({
        id: 'cond-span',
        name: 'condition-eval',
        type: SpanType.WORKFLOW_CONDITIONAL_EVAL,
        isRoot: true,
        attributes: { conditionIndex: 0, result: true },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: condSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'function',
        }),
      );
    });

    it('should map WORKFLOW_WAIT_EVENT to "function" type', async () => {
      const waitSpan = createMockSpan({
        id: 'wait-span',
        name: 'wait-event',
        type: SpanType.WORKFLOW_WAIT_EVENT,
        isRoot: true,
        attributes: { eventName: 'user-input', timeoutMs: 30000 },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: waitSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'function',
        }),
      );
    });

    it('should default to "task" type for other span types', async () => {
      const genericSpan = createMockSpan({
        id: 'generic-span',
        name: 'generic',
        type: SpanType.GENERIC,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: genericSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'task',
        }),
      );

      // Test other span types that should default to 'task'
      const agentSpan = createMockSpan({
        id: 'agent-span',
        name: 'agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: { agentId: 'test-agent' },
      });

      vi.clearAllMocks();
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: agentSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'task',
        }),
      );
    });
  });

  describe('Tool span chat shaping (unknown_tool fix)', () => {
    it('shapes TOOL_CALL input/output as OpenAI messages with the real tool name', async () => {
      const toolSpan = createMockSpan({
        id: 'tool-span-1',
        name: "tool: 'getWeather'",
        type: SpanType.TOOL_CALL,
        isRoot: true,
        entityName: 'getWeather',
        input: { city: 'Paris' },
        output: { temperatureC: 21, conditions: 'Sunny' },
        attributes: { toolId: 'getWeather' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: toolSpan,
      });

      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tool-span-1',
                    type: 'function',
                    function: { name: 'getWeather', arguments: '{"city":"Paris"}' },
                  },
                ],
              },
            ],
            output: {
              role: 'tool',
              content: '{"temperatureC":21,"conditions":"Sunny"}',
              tool_call_id: 'tool-span-1',
            },
          }),
        }),
      );
    });

    it('falls back to the name inside the span name when entityName is missing', async () => {
      const toolSpan = createMockSpan({
        id: 'tool-span-3',
        name: "tool: 'searchDocs'",
        type: SpanType.TOOL_CALL,
        isRoot: true,
        input: { q: 'mastra' },
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: toolSpan,
      });

      const call = mockLogger.startSpan.mock.calls.at(-1)![0];
      expect(call.event.input[0].tool_calls[0].function.name).toBe('searchDocs');
    });

    it('chat-shapes MCP_TOOL_CALL spans and pairs call/result with the same id', async () => {
      const mcpSpan = createMockSpan({
        id: 'mcp-span-1',
        name: "mcp_tool: 'read_file' on 'fs-server'",
        type: SpanType.MCP_TOOL_CALL,
        isRoot: true,
        entityName: 'read_file',
        input: { path: '/tmp/a.txt' },
        output: 'file contents',
        attributes: { mcpServer: 'fs-server' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: mcpSpan,
      });

      const call = mockLogger.startSpan.mock.calls.at(-1)![0];
      expect(call.event.input[0].tool_calls[0].function.name).toBe('read_file');
      expect(call.event.output).toEqual({
        role: 'tool',
        content: 'file contents',
        tool_call_id: 'mcp-span-1',
      });
    });

    it('chat-shapes PROVIDER_TOOL_CALL spans', async () => {
      const providerSpan = createMockSpan({
        id: 'provider-span-1',
        name: "provider_tool: 'code_execution'",
        type: SpanType.PROVIDER_TOOL_CALL,
        isRoot: true,
        entityName: 'code_execution',
        input: { code: 'print("hello")' },
        output: { stdout: 'hello' },
        attributes: { toolType: 'provider-tool', toolCallId: 'srvtoolu_123' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: providerSpan,
      });

      const call = mockLogger.startSpan.mock.calls.at(-1)![0];
      expect(call.event.input[0].tool_calls[0].function.name).toBe('code_execution');
      expect(call.event.input[0].tool_calls[0].id).toBe('srvtoolu_123');
      expect(call.event.output.tool_call_id).toBe('srvtoolu_123');
    });

    it('uses metadata.toolCallId when attributes.toolCallId is absent', async () => {
      const toolSpan = createMockSpan({
        id: 'sdk-tool-span',
        name: "tool: 'search'",
        type: SpanType.TOOL_CALL,
        isRoot: true,
        entityName: 'search',
        input: { query: 'test' },
        output: { results: [] },
        attributes: { toolType: 'tool' },
        metadata: { toolCallId: 'call_from_metadata' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: toolSpan,
      });

      const call = mockLogger.startSpan.mock.calls.at(-1)![0];
      expect(call.event.input[0].tool_calls[0].id).toBe('call_from_metadata');
      expect(call.event.output.tool_call_id).toBe('call_from_metadata');
    });
  });

  describe('LLM Generation Attributes', () => {
    it('should handle LLM generation with full attributes', async () => {
      const traceId = 'trace-id';
      const llmSpan = createMockSpan({
        id: 'llm-span',
        name: 'gpt-4-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: { messages: [{ role: 'user', content: 'Hello' }] },
        // Note: LLM output uses 'text' field, not 'content'
        output: { text: 'Hi there!' },
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
          usage: {
            inputTokens: 10,
            outputTokens: 5,
          },
          parameters: {
            temperature: 0.7,
            maxTokens: 100,
          },
          streaming: false,
          resultType: 'response_generation',
        },
        traceId,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith({
        spanId: 'llm-span',
        name: 'gpt-4-call',
        type: 'llm',
        // Roots pin rootSpanId to the Mastra trace ID with no span parents
        parentSpanIds: { parentSpanIds: [], rootSpanId: traceId },
        startTime: llmSpan.startTime.getTime() / 1000,
        event: {
          id: 'llm-span', // Row ID for logFeedback() compatibility
          // Input is transformed: { messages: [...] } -> [...] for Braintrust Thread view
          input: [{ role: 'user', content: 'Hello' }],
          // Output is transformed: { text: '...' } -> { role: 'assistant', content: '...' } for Braintrust Thread view
          output: { role: 'assistant', content: 'Hi there!' },
          metrics: {
            prompt_tokens: 10,
            completion_tokens: 5,
            tokens: 15,
          },
          metadata: {
            spanType: 'model_generation',
            model: 'gpt-4',
            provider: 'openai',
            streaming: false,
            resultType: 'response_generation',
            modelParameters: {
              temperature: 0.7,
              maxTokens: 100,
            },
            'mastra-trace-id': traceId,
          },
        },
      });
    });

    it.each([
      ['a provider-reported charge', 'provider_reported', 0.000967, 0.000967],
      ['a zero bring-your-own-key charge', 'provider_reported', 0, undefined],
      ['a Mastra price estimate', 'estimated', 0.000967, undefined],
    ])('should price the span in Braintrust with %s', async (_, source, estimatedCost, expected) => {
      const llmSpan = createMockSpan({
        id: 'priced-llm',
        name: 'llm',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        attributes: {
          model: 'zai/glm-4.7-flash',
          usage: { inputTokens: 13780, outputTokens: 6 },
        },
      });
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: llmSpan });

      llmSpan.endTime = new Date();
      llmSpan.attributes = {
        ...llmSpan.attributes,
        costContext: { estimatedCost, costUnit: 'USD', costMetadata: { source } },
      };
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: llmSpan });

      const logged = mockSpan.log.mock.calls.at(-1)[0];
      expect(logged.metrics.estimated_cost).toBe(expected);
      expect(logged.metadata.costContext.estimatedCost).toBe(estimatedCost);
    });

    it('should handle minimal LLM generation attributes', async () => {
      const traceId = 'trace-id';

      const llmSpan = createMockSpan({
        id: 'minimal-llm',
        name: 'simple-llm',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        attributes: {
          model: 'gpt-3.5-turbo',
        },
        traceId,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith({
        spanId: 'minimal-llm',
        name: 'simple-llm',
        type: 'llm',
        startTime: llmSpan.startTime.getTime() / 1000,
        // Roots pin rootSpanId to the Mastra trace ID with no span parents
        parentSpanIds: { parentSpanIds: [], rootSpanId: traceId },
        event: {
          id: 'minimal-llm', // Row ID for logFeedback() compatibility
          metadata: {
            spanType: 'model_generation',
            model: 'gpt-3.5-turbo',
            'mastra-trace-id': traceId,
          },
        },
      });
    });

    /**
     * Test for GitHub issue #9848: Braintrust Thread view not showing data
     *
     * According to Braintrust documentation, the Thread view expects the `input`
     * field for LLM spans to be a direct array of messages in OpenAI format:
     *
     *   input: [{ role: 'user', content: 'Hello' }]
     *
     * NOT wrapped in an object:
     *
     *   input: { messages: [{ role: 'user', content: 'Hello' }] }
     *
     * This test verifies that the BraintrustExporter transforms the input format
     * correctly for LLM spans so the Thread view displays messages properly.
     *
     * @see https://github.com/mastra-ai/mastra/issues/9848
     * @see https://www.braintrust.dev/docs/guides/traces/customize
     */
    it('should format LLM input as direct messages array for Thread view (issue #9848)', async () => {
      // Mastra currently passes messages wrapped in an object
      const llmSpan = createMockSpan({
        id: 'thread-view-llm',
        name: 'gpt-4-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: { messages: [{ role: 'user', content: 'What is the weather?' }] },
        // Note: LLM output uses 'text' field, not 'content'
        output: { text: 'The weather is sunny.' },
        attributes: {
          model: 'gpt-4',
          provider: 'openai',
        },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Braintrust Thread view expects:
      // - input to be a direct array of messages in OpenAI format
      // - output to be { role: 'assistant', content: '...' } format
      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            // Thread view requires direct array format for messages to display
            input: [{ role: 'user', content: 'What is the weather?' }],
            output: { role: 'assistant', content: 'The weather is sunny.' },
          }),
        }),
      );
    });
  });

  /**
   * Test for GitHub issue #11735: Thread view truncated for last turn in Braintrust
   *
   * When an LLM generation includes tool calls, the Braintrust exporter should
   * reconstruct the output in OpenAI format by examining child TOOL_CALL spans.
   *
   * The span hierarchy for tool use looks like:
   *   MODEL_GENERATION (parent)
   *     └── TOOL_CALL (child) - contains tool input (args) and output (result)
   *
   * When the MODEL_GENERATION span ends, the exporter should look at completed
   * child TOOL_CALL spans and reconstruct the Thread view output as:
   *   1. Assistant message with tool_calls array
   *   2. Tool message(s) with results
   *   3. Final assistant message with text content
   *
   * @see https://github.com/mastra-ai/mastra/issues/11735
   */
  it('should reconstruct LLM output from steps for Thread view (issue #11735)', async () => {
    const traceId = 'step-output-reconstruction-trace';

    // Create the MODEL_GENERATION span - no modelSteps in output, just final text
    const llmSpan = createMockSpan({
      id: 'model-gen-span',
      traceId,
      name: 'gpt-4-call',
      type: SpanType.MODEL_GENERATION,
      isRoot: true,
      input: [{ role: 'user', content: 'What is 2+2?' }],
      // Simple output - just the final text response
      output: {
        text: 'The answer is 4.',
      },
      attributes: { model: 'gpt-4', provider: 'openai' },
    });

    // Create MODEL_STEP span (step 0) - contains the tool call
    // MODEL_STEP output has the toolCalls array from the LLM response
    const modelStep0Span = createMockSpan({
      id: 'model-step-0-span',
      traceId,
      name: 'Model Step 0',
      type: SpanType.MODEL_STEP,
      isRoot: false,
      input: {},
      // MODEL_STEP output contains toolCalls from the LLM response
      output: {
        text: '',
        toolCalls: [{ toolCallId: 'tc-1', toolName: 'calculator', args: { a: 2, b: 2 } }],
      },
      attributes: { stepIndex: 0 },
    });
    modelStep0Span.parentSpanId = llmSpan.id;

    // Create TOOL_CALL span - child of MODEL_STEP, contains the tool execution result
    const toolCallSpan = createMockSpan({
      id: 'tool-call-span',
      traceId,
      name: "tool: 'calculator'",
      type: SpanType.TOOL_CALL,
      isRoot: false,
      entityName: 'calculator',
      input: { a: 2, b: 2 },
      output: {
        result: 4,
      },
      attributes: { toolCallId: 'tc-1', success: true },
    });
    toolCallSpan.parentSpanId = modelStep0Span.id;

    // Create MODEL_STEP span (step 1) - contains the final text response
    const modelStep1Span = createMockSpan({
      id: 'model-step-1-span',
      traceId,
      name: 'Model Step 1',
      type: SpanType.MODEL_STEP,
      isRoot: false,
      input: {},
      // Final step has the text response
      output: {
        text: 'The answer is 4.',
        toolCalls: [],
      },
      attributes: { stepIndex: 1 },
    });
    modelStep1Span.parentSpanId = llmSpan.id;

    // Start all spans in order
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: llmSpan,
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: modelStep0Span,
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: toolCallSpan,
    });

    // End TOOL_CALL span first (tool execution completes)
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...toolCallSpan, endTime: new Date() },
    });

    // End MODEL_STEP 0 (first LLM call with tool calls)
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...modelStep0Span, endTime: new Date() },
    });

    // Start and end MODEL_STEP 1 (second LLM call with final response)
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: modelStep1Span,
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...modelStep1Span, endTime: new Date() },
    });

    // Reset mock to capture only the MODEL_GENERATION end call
    mockSpan.log.mockClear();

    // End MODEL_GENERATION span - this should reconstruct output from child spans
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...llmSpan, endTime: new Date() },
    });

    // The output should be reconstructed from MODEL_STEP and TOOL_CALL spans into OpenAI format:
    // 1. Assistant message with tool_calls array (from MODEL_STEP 0 output.toolCalls)
    // 2. Tool message with result (from TOOL_CALL span output)
    // 3. Final assistant message with text (from MODEL_STEP 1 output.text)
    expect(mockSpan.log).toHaveBeenCalledWith(
      expect.objectContaining({
        output: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'tc-1',
                type: 'function',
                function: { name: 'calculator', arguments: '{"a":2,"b":2}' },
              },
            ],
          },
          { role: 'tool', content: '{"result":4}', tool_call_id: 'tc-1' },
          { role: 'assistant', content: 'The answer is 4.' },
        ],
      }),
    );
  });

  it('should reconstruct LLM output with MCP tool results for Thread view', async () => {
    const traceId = 'mcp-step-output-reconstruction-trace';

    const llmSpan = createMockSpan({
      id: 'mcp-model-gen-span',
      traceId,
      name: 'gpt-4-call',
      type: SpanType.MODEL_GENERATION,
      isRoot: true,
      input: [{ role: 'user', content: 'List the files in /tmp' }],
      output: {
        text: 'There are 2 files.',
      },
      attributes: { model: 'gpt-4', provider: 'openai' },
    });

    const modelStep0Span = createMockSpan({
      id: 'mcp-model-step-0-span',
      traceId,
      name: 'Model Step 0',
      type: SpanType.MODEL_STEP,
      isRoot: false,
      input: {},
      output: {
        text: '',
        toolCalls: [{ toolCallId: 'mcp-tc-1', toolName: 'list_files', args: { path: '/tmp' } }],
      },
      attributes: { stepIndex: 0 },
    });
    modelStep0Span.parentSpanId = llmSpan.id;

    const mcpToolCallSpan = createMockSpan({
      id: 'mcp-tool-call-span',
      traceId,
      name: "mcp_tool: 'list_files' on 'filesystem-server'",
      type: SpanType.MCP_TOOL_CALL,
      isRoot: false,
      entityName: 'list_files',
      input: { path: '/tmp' },
      output: {
        files: ['a.txt', 'b.txt'],
      },
      attributes: { mcpServer: 'filesystem-server', toolCallId: 'mcp-tc-1', success: true },
    });
    mcpToolCallSpan.parentSpanId = modelStep0Span.id;

    const modelStep1Span = createMockSpan({
      id: 'mcp-model-step-1-span',
      traceId,
      name: 'Model Step 1',
      type: SpanType.MODEL_STEP,
      isRoot: false,
      input: {},
      output: {
        text: 'There are 2 files.',
        toolCalls: [],
      },
      attributes: { stepIndex: 1 },
    });
    modelStep1Span.parentSpanId = llmSpan.id;

    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: llmSpan });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: modelStep0Span });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: mcpToolCallSpan });
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...mcpToolCallSpan, endTime: new Date() },
    });
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...modelStep0Span, endTime: new Date() },
    });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: modelStep1Span });
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...modelStep1Span, endTime: new Date() },
    });

    mockSpan.log.mockClear();

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...llmSpan, endTime: new Date() },
    });

    expect(mockSpan.log).toHaveBeenCalledWith(
      expect.objectContaining({
        output: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'mcp-tc-1',
                type: 'function',
                function: { name: 'list_files', arguments: '{"path":"/tmp"}' },
              },
            ],
          },
          { role: 'tool', content: '{"files":["a.txt","b.txt"]}', tool_call_id: 'mcp-tc-1' },
          { role: 'assistant', content: 'There are 2 files.' },
        ],
      }),
    );
  });

  it('should resolve toolCallId from metadata when absent from attributes', async () => {
    const traceId = 'metadata-tool-call-id-trace';

    const llmSpan = createMockSpan({
      id: 'meta-model-gen-span',
      traceId,
      name: 'gpt-4-call',
      type: SpanType.MODEL_GENERATION,
      isRoot: true,
      input: [{ role: 'user', content: 'What is 2+2?' }],
      output: { text: 'The answer is 4.' },
      attributes: { model: 'gpt-4', provider: 'openai' },
    });

    const modelStepSpan = createMockSpan({
      id: 'meta-model-step-span',
      traceId,
      name: 'Model Step 0',
      type: SpanType.MODEL_STEP,
      isRoot: false,
      input: {},
      output: {
        text: '',
        toolCalls: [{ toolCallId: 'meta-tc-1', toolName: 'calculator', args: { a: 2, b: 2 } }],
      },
      attributes: { stepIndex: 0 },
    });
    modelStepSpan.parentSpanId = llmSpan.id;

    // Agent SDK tool spans carry toolCallId in metadata rather than attributes
    const toolCallSpan = createMockSpan({
      id: 'meta-tool-call-span',
      traceId,
      name: "tool: 'calculator'",
      type: SpanType.TOOL_CALL,
      isRoot: false,
      entityName: 'calculator',
      input: { a: 2, b: 2 },
      output: { result: 4 },
      attributes: { toolType: 'tool' },
      metadata: { toolCallId: 'meta-tc-1' },
    });
    toolCallSpan.parentSpanId = modelStepSpan.id;

    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: llmSpan });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: modelStepSpan });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: toolCallSpan });
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...toolCallSpan, endTime: new Date() },
    });
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...modelStepSpan, endTime: new Date() },
    });

    mockSpan.log.mockClear();

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_ENDED,
      exportedSpan: { ...llmSpan, endTime: new Date() },
    });

    expect(mockSpan.log).toHaveBeenCalledWith(
      expect.objectContaining({
        output: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'meta-tc-1',
                type: 'function',
                function: { name: 'calculator', arguments: '{"a":2,"b":2}' },
              },
            ],
          },
          { role: 'tool', content: '{"result":4}', tool_call_id: 'meta-tc-1' },
          { role: 'assistant', content: 'The answer is 4.' },
        ],
      }),
    );
  });

  describe('AI SDK v5 Message Conversion', () => {
    it('should convert AI SDK v5 user messages to OpenAI format', async () => {
      const llmSpan = createMockSpan({
        id: 'ai-sdk-v5-user',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: [{ type: 'text', text: 'Hello!' }] },
        ],
        output: { text: 'Hi there!' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              { role: 'system', content: 'You are helpful.' },
              { role: 'user', content: 'Hello!' },
            ],
          }),
        }),
      );
    });

    it('should convert AI SDK v5 assistant messages with tool calls to OpenAI format', async () => {
      const llmSpan = createMockSpan({
        id: 'ai-sdk-v5-tools',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Let me calculate.' },
              { type: 'tool-call', toolCallId: 'call_123', toolName: 'calculator', args: { a: 2, b: 2 } },
            ],
          },
        ],
        output: { text: 'The answer is 4.' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              { role: 'user', content: 'What is 2+2?' },
              {
                role: 'assistant',
                content: 'Let me calculate.',
                tool_calls: [
                  {
                    id: 'call_123',
                    type: 'function',
                    function: { name: 'calculator', arguments: '{"a":2,"b":2}' },
                  },
                ],
              },
            ],
          }),
        }),
      );
    });

    it('should convert AI SDK v5 tool result messages to OpenAI format', async () => {
      const llmSpan = createMockSpan({
        id: 'ai-sdk-v5-tool-result',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          { role: 'user', content: 'Calculate 2+2' },
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'call_123', output: { result: 4 } }],
          },
        ],
        output: { text: '4' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              { role: 'user', content: 'Calculate 2+2' },
              { role: 'tool', content: '{"result":4}', tool_call_id: 'call_123' },
            ],
          }),
        }),
      );
    });

    it('should handle mixed OpenAI and AI SDK v5 message formats', async () => {
      const llmSpan = createMockSpan({
        id: 'mixed-formats',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          { role: 'system', content: 'Be helpful.' }, // Already OpenAI format
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] }, // AI SDK v5 format
          { role: 'assistant', content: 'Hello!' }, // Already OpenAI format
        ],
        output: { text: 'Done' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              { role: 'system', content: 'Be helpful.' },
              { role: 'user', content: 'Hi' },
              { role: 'assistant', content: 'Hello!' },
            ],
          }),
        }),
      );
    });

    it('should handle tool calls with input field instead of args', async () => {
      const llmSpan = createMockSpan({
        id: 'tool-input-field',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: 'call_456', toolName: 'search', input: { query: 'test' } }],
          },
        ],
        output: { text: 'Found it.' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_456',
                    type: 'function',
                    function: { name: 'search', arguments: '{"query":"test"}' },
                  },
                ],
              },
            ],
          }),
        }),
      );
    });

    it('should handle tool results with v4 result field instead of output', async () => {
      const llmSpan = createMockSpan({
        id: 'tool-result-v4',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          { role: 'user', content: 'Calculate 2+2' },
          {
            role: 'tool',
            // AI SDK v4 uses 'result' instead of 'output'
            content: [{ type: 'tool-result', toolCallId: 'call_123', result: { answer: 4, operation: 'add' } }],
          },
        ],
        output: { text: '4' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              { role: 'user', content: 'Calculate 2+2' },
              { role: 'tool', content: '{"answer":4,"operation":"add"}', tool_call_id: 'call_123' },
            ],
          }),
        }),
      );
    });

    it('should handle empty content arrays gracefully', async () => {
      const llmSpan = createMockSpan({
        id: 'empty-content',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          { role: 'user', content: [] },
          { role: 'assistant', content: [] },
        ],
        output: { text: 'Response' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              { role: 'user', content: '' },
              { role: 'assistant', content: '' },
            ],
          }),
        }),
      );
    });

    it('should handle image content parts with placeholder', async () => {
      const llmSpan = createMockSpan({
        id: 'image-content',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this image?' },
              { type: 'image', image: 'base64data...', mimeType: 'image/png' },
            ],
          },
        ],
        output: { text: 'I see a cat.' },
        attributes: { model: 'gpt-4-vision' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [{ role: 'user', content: 'What is in this image?\n[image]' }],
          }),
        }),
      );
    });

    it('should handle file content parts with filename', async () => {
      const llmSpan = createMockSpan({
        id: 'file-content',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Analyze this document' },
              { type: 'file', filename: 'report.pdf', data: 'base64data...' },
            ],
          },
        ],
        output: { text: 'Analysis complete.' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [{ role: 'user', content: 'Analyze this document\n[file: report.pdf]' }],
          }),
        }),
      );
    });

    it('should handle file content parts without filename', async () => {
      const llmSpan = createMockSpan({
        id: 'file-no-name',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Check this file' },
              { type: 'file', data: 'base64data...' },
            ],
          },
        ],
        output: { text: 'Done.' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [{ role: 'user', content: 'Check this file\n[file]' }],
          }),
        }),
      );
    });

    it('should handle reasoning content parts with text preview', async () => {
      const llmSpan = createMockSpan({
        id: 'reasoning-content',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'Let me think about this step by step...' },
              { type: 'text', text: 'The answer is 42.' },
            ],
          },
        ],
        output: { text: 'Done.' },
        attributes: { model: 'claude-3' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              {
                role: 'assistant',
                content: '[reasoning: Let me think about this step by step...]\nThe answer is 42.',
              },
            ],
          }),
        }),
      );
    });

    it('should truncate long reasoning text in preview', async () => {
      const longReasoning = 'A'.repeat(200);
      const llmSpan = createMockSpan({
        id: 'long-reasoning',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: longReasoning },
              { type: 'text', text: 'Done.' },
            ],
          },
        ],
        output: { text: 'Done.' },
        attributes: { model: 'claude-3' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [
              {
                role: 'assistant',
                content: `[reasoning: ${'A'.repeat(100)}...]\nDone.`,
              },
            ],
          }),
        }),
      );
    });

    it('should handle unknown content types gracefully', async () => {
      const llmSpan = createMockSpan({
        id: 'unknown-content',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Hello' },
              { type: 'custom-type', data: 'some data' },
            ],
          },
        ],
        output: { text: 'Hi!' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [{ role: 'user', content: 'Hello\n[custom-type]' }],
          }),
        }),
      );
    });

    it('should handle null/undefined tool results gracefully', async () => {
      const llmSpan = createMockSpan({
        id: 'null-tool-result',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'call_123', output: null }],
          },
        ],
        output: { text: 'Done.' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [{ role: 'tool', content: '', tool_call_id: 'call_123' }],
          }),
        }),
      );
    });

    it('should handle undefined tool results (missing output/result fields)', async () => {
      const llmSpan = createMockSpan({
        id: 'undefined-tool-result',
        name: 'llm-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        input: [
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'call_456' }], // no output or result field
          },
        ],
        output: { text: 'Done.' },
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          event: expect.objectContaining({
            input: [{ role: 'tool', content: '', tool_call_id: 'call_456' }],
          }),
        }),
      );
    });
  });

  describe('Span Updates', () => {
    it('should log updates to existing spans', async () => {
      // First, start a span
      const toolSpan = createMockSpan({
        id: 'tool-span',
        name: 'calculator',
        type: SpanType.TOOL_CALL,
        isRoot: true,
        attributes: { toolId: 'calc', success: false },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: toolSpan,
      });

      // Then update it
      toolSpan.attributes = {
        ...toolSpan.attributes,
        success: true,
      } as ToolCallAttributes;
      toolSpan.output = { result: 42 };

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_UPDATED,
        exportedSpan: toolSpan,
      });

      expect(mockSpan.log).toHaveBeenCalledWith({
        output: { role: 'tool', content: '{"result":42}', tool_call_id: 'tool-span' },
        metadata: {
          spanType: 'tool_call',
          toolId: 'calc',
          success: true,
        },
      });
    });

    it('should log updates to LLM generations', async () => {
      const llmSpan = createMockSpan({
        id: 'llm-span',
        name: 'gpt-4-call',
        type: SpanType.MODEL_GENERATION,
        isRoot: true,
        attributes: { model: 'gpt-4' },
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: llmSpan,
      });

      // Update with usage info
      llmSpan.attributes = {
        ...llmSpan.attributes,
        usage: { inputTokens: 100, outputTokens: 50 },
      } as ModelGenerationAttributes;
      // Note: LLM output uses 'text' field, not 'content'
      llmSpan.output = { text: 'Updated response' };

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_UPDATED,
        exportedSpan: llmSpan,
      });

      expect(mockSpan.log).toHaveBeenCalledWith({
        // Output is transformed: { text: '...' } -> { role: 'assistant', content: '...' } for Braintrust Thread view
        output: { role: 'assistant', content: 'Updated response' },
        metrics: { prompt_tokens: 100, completion_tokens: 50, tokens: 150 },
        metadata: {
          spanType: 'model_generation',
          model: 'gpt-4',
        },
      });
    });
  });

  describe('Span Ending', () => {
    it('should end span and log final data', async () => {
      const span = createMockSpan({
        id: 'test-span',
        name: 'test',
        type: SpanType.GENERIC,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: span,
      });

      span.endTime = new Date();
      span.output = { result: 'success' };

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: span,
      });

      expect(mockSpan.log).toHaveBeenCalledWith({
        output: { result: 'success' },
        metadata: {
          spanType: 'generic',
        },
      });

      expect(mockSpan.end).toHaveBeenCalledWith({ endTime: span.endTime.getTime() / 1000 });
    });

    it('should handle spans with error information', async () => {
      const errorSpan = createMockSpan({
        id: 'error-span',
        name: 'failing-operation',
        type: SpanType.TOOL_CALL,
        isRoot: true,
        attributes: { toolId: 'failing-tool' },
        errorInfo: {
          message: 'Tool execution failed',
          id: 'TOOL_ERROR',
          category: 'EXECUTION',
        },
      });

      errorSpan.endTime = new Date();

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: errorSpan,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: errorSpan,
      });

      expect(mockSpan.log).toHaveBeenCalledWith({
        error: 'Tool execution failed',
        metadata: {
          spanType: 'tool_call',
          toolId: 'failing-tool',
          errorDetails: {
            message: 'Tool execution failed',
            id: 'TOOL_ERROR',
            category: 'EXECUTION',
          },
        },
      });

      expect(mockSpan.end).toHaveBeenCalledWith({ endTime: errorSpan.endTime.getTime() / 1000 });
    });

    it('should clean up traceMap when root span ends', async () => {
      const rootSpan = createMockSpan({
        id: 'root-span',
        name: 'root',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      const traceData = exporter._getTraceData(rootSpan.traceId);

      // Verify trace was created
      expect(traceData.activeSpanCount()).toBeGreaterThan(0);

      rootSpan.endTime = new Date();

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: rootSpan,
      });

      // Wait for cleanup delay (config uses 10ms)
      await vi.advanceTimersByTimeAsync(20);

      const newTraceData = exporter._getTraceData(rootSpan.traceId);

      // Trace should be cleaned up since this was the only active span
      // (traceData is always created if it doesn't exist, but the old object
      // should have been cleaned up.)
      expect(traceData).not.toBe(newTraceData);
    });
  });

  describe('Event Span Handling', () => {
    it('should create zero-duration spans for root event spans', async () => {
      const traceId = 'trace-id';

      const eventSpan = createMockSpan({
        id: 'event-span',
        name: 'user-feedback',
        type: SpanType.GENERIC,
        isRoot: true,
        attributes: {
          eventType: 'user_feedback',
          rating: 5,
        },
        output: { message: 'Great response!' },
        traceId,
      });
      eventSpan.isEvent = true;

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: eventSpan,
      });

      // Should create logger for root event
      expect(mockInitLogger).toHaveBeenCalledWith({
        projectName: 'mastra-tracing',
        apiKey: 'test-api-key',
        appUrl: 'https://test-braintrust.com',
        debug: true,
      });

      // Should create span with zero duration (matching start/end times)
      // Root event spans should NOT have parentSpanIds
      // Data properties are passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith({
        spanId: 'event-span',
        name: 'user-feedback',
        type: 'task',
        // Roots pin rootSpanId to the Mastra trace ID with no span parents
        parentSpanIds: { parentSpanIds: [], rootSpanId: traceId },
        startTime: eventSpan.startTime.getTime() / 1000,
        event: {
          id: 'event-span', // Row ID for logFeedback() compatibility
          output: { message: 'Great response!' },
          metadata: {
            spanType: 'generic',
            eventType: 'user_feedback',
            rating: 5,
            'mastra-trace-id': traceId,
          },
        },
      });

      // Should immediately end with same timestamp
      expect(mockSpan.end).toHaveBeenCalledWith({ endTime: eventSpan.startTime.getTime() / 1000 });
    });

    it('should create zero-duration child spans for child event spans', async () => {
      // First create root span
      const traceId = 'trace-id';

      const rootSpan = createMockSpan({
        id: 'root-span',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
        traceId,
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      // Then create child event span
      const childEventSpan = createMockSpan({
        id: 'child-event',
        name: 'tool-result',
        type: SpanType.GENERIC,
        isRoot: false,
        attributes: {
          toolName: 'calculator',
          success: true,
        },
        output: { result: 42 },
        traceId,
      });
      childEventSpan.isEvent = true;
      childEventSpan.parentSpanId = 'root-span';

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: childEventSpan,
      });

      // Should create child span on parent
      // The startSpan() chain handles parent-child relationships automatically
      // Data properties are passed via the event parameter
      expect(mockSpan.startSpan).toHaveBeenCalledWith({
        spanId: 'child-event',
        name: 'tool-result',
        type: 'task',
        startTime: childEventSpan.startTime.getTime() / 1000,
        event: {
          id: 'child-event', // Row ID for logFeedback() compatibility
          output: { result: 42 },
          metadata: {
            spanType: 'generic',
            toolName: 'calculator',
            success: true,
            'mastra-trace-id': traceId,
          },
        },
      });
    });

    it('should handle orphan event spans gracefully', async () => {
      const orphanEventSpan = createMockSpan({
        id: 'orphan-event',
        name: 'orphan',
        type: SpanType.GENERIC,
        isRoot: false,
        attributes: {},
      });
      orphanEventSpan.isEvent = true;
      orphanEventSpan.traceId = 'missing-trace';

      // Should not throw
      await expect(
        exporter.exportTracingEvent({
          type: TracingEventType.SPAN_STARTED,
          exportedSpan: orphanEventSpan,
        }),
      ).resolves.not.toThrow();

      // Should not create any spans
      expect(mockLogger.startSpan).not.toHaveBeenCalled();
      expect(mockSpan.startSpan).not.toHaveBeenCalled();
    });
  });

  describe('Error Handling', () => {
    it('should handle missing traces gracefully', async () => {
      const orphanSpan = createMockSpan({
        id: 'orphan-span',
        name: 'orphan',
        type: SpanType.TOOL_CALL,
        isRoot: false,
        attributes: { toolId: 'orphan-tool' },
      });

      // Should not throw when trying to create child span without parent
      await expect(
        exporter.exportTracingEvent({
          type: TracingEventType.SPAN_STARTED,
          exportedSpan: orphanSpan,
        }),
      ).resolves.not.toThrow();

      // Should not create any spans
      expect(mockLogger.startSpan).not.toHaveBeenCalled();
    });

    it('should handle missing spans gracefully', async () => {
      const span = createMockSpan({
        id: 'missing-span',
        name: 'missing',
        type: SpanType.GENERIC,
        isRoot: true,
        attributes: {},
      });

      // Try to update non-existent span
      await expect(
        exporter.exportTracingEvent({
          type: TracingEventType.SPAN_UPDATED,
          exportedSpan: span,
        }),
      ).resolves.not.toThrow();

      // Try to end non-existent span
      await expect(
        exporter.exportTracingEvent({
          type: TracingEventType.SPAN_ENDED,
          exportedSpan: span,
        }),
      ).resolves.not.toThrow();
    });
  });

  describe('Tags Support', () => {
    it('should include tags in event for root spans with tags', async () => {
      const rootSpanWithTags = createMockSpan({
        id: 'root-with-tags',
        name: 'tagged-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: { agentId: 'agent-123' },
        tags: ['production', 'experiment-v2', 'user-request'],
      });

      const event: TracingEvent = {
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpanWithTags,
      };

      await exporter.exportTracingEvent(event);

      // Data properties (including tags) should be passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'tagged-agent',
          spanId: 'root-with-tags',
          event: expect.objectContaining({
            tags: ['production', 'experiment-v2', 'user-request'],
            metadata: expect.objectContaining({
              'mastra-trace-id': rootSpanWithTags.traceId,
            }),
          }),
        }),
      );
    });

    it('should not include tags in event when tags array is empty', async () => {
      const rootSpanEmptyTags = createMockSpan({
        id: 'root-empty-tags',
        name: 'agent-no-tags',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: { agentId: 'agent-123' },
        tags: [],
      });

      const event: TracingEvent = {
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpanEmptyTags,
      };

      await exporter.exportTracingEvent(event);
      expect(mockLogger.startSpan).toHaveBeenCalledOnce();

      // Event should not contain tags when tags array is empty
      const call = mockLogger.startSpan.mock.calls[0][0];
      expect(call.event.tags).toBeUndefined();
    });

    it('should not include tags in event when tags is undefined', async () => {
      const rootSpanNoTags = createMockSpan({
        id: 'root-no-tags',
        name: 'agent-undefined-tags',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: { agentId: 'agent-123' },
      });
      // tags is undefined by default

      const event: TracingEvent = {
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpanNoTags,
      };

      await exporter.exportTracingEvent(event);
      expect(mockLogger.startSpan).toHaveBeenCalledOnce();

      // Event should not contain tags when tags is undefined
      const callArg = mockLogger.startSpan.mock.calls[0][0];
      expect(callArg.event.tags).toBeUndefined();
    });

    it('should include tags with workflow spans', async () => {
      const workflowSpanWithTags = createMockSpan({
        id: 'workflow-with-tags',
        name: 'data-processing-workflow',
        type: SpanType.WORKFLOW_RUN,
        isRoot: true,
        attributes: { workflowId: 'wf-123' },
        tags: ['batch-processing', 'priority-high'],
      });

      const event: TracingEvent = {
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: workflowSpanWithTags,
      };

      await exporter.exportTracingEvent(event);

      // Tags and metadata should be in the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'data-processing-workflow',
          spanId: 'workflow-with-tags',
          event: expect.objectContaining({
            tags: ['batch-processing', 'priority-high'],
            metadata: expect.objectContaining({
              'mastra-trace-id': workflowSpanWithTags.traceId,
            }),
          }),
        }),
      );
    });

    it('should not include tags for child spans (only root spans get tags)', async () => {
      // First create a root span with tags
      const rootSpan = createMockSpan({
        id: 'root-span-tags',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
        tags: ['root-tag'],
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      // Clear mocks to check child span calls
      mockSpan.startSpan.mockClear();

      // Create child span (should not have tags even if we set them)
      // Child spans should not have tags set by the system
      // but let's verify the exporter handles it correctly even if accidentally set
      const childSpan = createMockSpan({
        id: 'child-span-tags',
        name: 'child-tool',
        type: SpanType.TOOL_CALL,
        isRoot: false,
        attributes: { toolId: 'calculator' },
        tags: ['should-not-appear'],
      });
      childSpan.traceId = rootSpan.traceId;
      childSpan.parentSpanId = 'root-span-tags';

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: childSpan,
      });

      // Check that the event for child span does not include tags
      const startSpanCall = mockSpan.startSpan.mock.calls[0][0];
      expect(startSpanCall.event.tags).toBeUndefined();
    });

    it('should include tags only on initial event, not on updates or end', async () => {
      const rootSpanWithTags = createMockSpan({
        id: 'root-lifecycle-tags',
        name: 'lifecycle-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: { agentId: 'agent-123' },
        tags: ['lifecycle-tag'],
      });

      // Start span - tags should be in the event parameter
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpanWithTags,
      });

      // Verify tags and metadata were passed via the event parameter
      expect(mockLogger.startSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'lifecycle-agent',
          spanId: 'root-lifecycle-tags',
          event: expect.objectContaining({
            tags: ['lifecycle-tag'],
            metadata: expect.objectContaining({
              'mastra-trace-id': rootSpanWithTags.traceId,
            }),
          }),
        }),
      );

      // Clear mock for update
      mockSpan.log.mockClear();

      // Update span
      rootSpanWithTags.output = { result: 'updated' };
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_UPDATED,
        exportedSpan: rootSpanWithTags,
      });

      expect(mockSpan.log).toHaveBeenCalledOnce();

      // Update log should NOT include tags (tags are only sent once on start)
      const updateLogCall = mockSpan.log.mock.calls[0][0];
      expect(updateLogCall.tags).toBeUndefined();
      expect(updateLogCall.output).toEqual({ result: 'updated' });

      // Clear mock for end
      mockSpan.log.mockClear();

      // End span
      rootSpanWithTags.endTime = new Date();
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: rootSpanWithTags,
      });

      expect(mockSpan.log).toHaveBeenCalledOnce();

      // End log should NOT include tags
      const endLogCall = mockSpan.log.mock.calls[0][0];
      expect(endLogCall.tags).toBeUndefined();
    });
  });

  describe('Shutdown', () => {
    it('should end all spans and clear traceMap', async () => {
      // Create some spans
      const rootSpan = createMockSpan({
        id: 'root-span',
        name: 'root',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      // Verify maps have data
      expect(exporter._traceMapSize).toBeGreaterThan(0);

      // Shutdown - TrackingExporter now aborts all open spans
      await exporter.shutdown();

      // Verify span was aborted with error logged and then ended
      expect(mockSpan.log).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Observability is shutting down.',
        }),
      );
      expect(mockSpan.end).toHaveBeenCalled();

      // Verify maps were cleared
      expect(exporter._traceMapSize).toBe(0);
    });

    it('should handle shutdown when exporter is disabled', async () => {
      const disabledExporter = new BraintrustExporter({});

      // Should not throw
      await expect(disabledExporter.shutdown()).resolves.not.toThrow();
    });
  });

  describe('Span Nesting (SDK handles parent-child relationships)', () => {
    it('should pin root rootSpanId and let the SDK startSpan() chain handle child nesting', async () => {
      // Create root span
      const rootSpan = createMockSpan({
        id: 'root-span-id',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      });

      // Root span pins rootSpanId to the Mastra trace ID with no span parents
      const rootStartSpanCall = mockLogger.startSpan.mock.calls[0][0];
      expect(rootStartSpanCall.parentSpanIds).toEqual({ parentSpanIds: [], rootSpanId: rootSpan.traceId });

      vi.clearAllMocks();

      // Create child span
      const childSpan = createMockSpan({
        id: 'child-span-id',
        name: 'child-tool',
        type: SpanType.TOOL_CALL,
        isRoot: false,
        attributes: { toolId: 'calculator' },
      });
      childSpan.traceId = rootSpan.traceId;
      childSpan.parentSpanId = 'root-span-id';

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: childSpan,
      });

      // Child span should also not have parentSpanIds - SDK handles it via startSpan() chain
      const childStartSpanCall = mockSpan.startSpan.mock.calls[0][0];
      expect(childStartSpanCall.parentSpanIds).toBeUndefined();
    });

    it('should link a resumed root span to its persisted parent', async () => {
      // A workflow resumed after suspend: core restores the trace ID and
      // parent span ID from the snapshot and marks it with resumedFromSpanId
      const resumedRoot = createMockSpan({
        id: 'resumed-root-id',
        name: 'workflow-run-resumed',
        type: SpanType.WORKFLOW_RUN,
        isRoot: true,
        attributes: {},
        parentSpanId: 'suspended-span-id',
        metadata: { resumed: true, resumedFromSpanId: 'suspended-span-id' },
        traceId: 'persisted-trace-id',
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: resumedRoot,
      });

      const startSpanCall = mockLogger.startSpan.mock.calls[0][0];
      expect(startSpanCall.parentSpanIds).toEqual({
        spanId: 'suspended-span-id',
        rootSpanId: 'persisted-trace-id',
      });
    });

    it('should link a run nested with nestUnderParent to its parent', async () => {
      const nestedRoot = createMockSpan({
        id: 'judge-root-id',
        name: 'agent-run',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
        traceId: 'turn-trace-id',
      });
      nestedRoot.externalParentSpanId = 'turn-span-id';
      nestedRoot.nestedUnderParent = true;

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: nestedRoot,
      });

      const startSpanCall = mockLogger.startSpan.mock.calls[0][0];
      expect(startSpanCall.parentSpanIds).toEqual({ spanId: 'turn-span-id', rootSpanId: 'turn-trace-id' });
    });

    it('should not link a root span whose parent was never exported to Braintrust', async () => {
      // A root under an ambient OTEL parent (via the bridge) has a
      // parentSpanId, but that span only exists in the OTEL backend —
      // linking to it would leave the Braintrust trace without a root
      const bridgedRoot = createMockSpan({
        id: 'bridged-root-id',
        name: 'agent-run',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
        parentSpanId: 'ambient-otel-span-id',
        traceId: 'otel-trace-id',
      });

      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: bridgedRoot,
      });

      const startSpanCall = mockLogger.startSpan.mock.calls[0][0];
      expect(startSpanCall.parentSpanIds).toEqual({ parentSpanIds: [], rootSpanId: 'otel-trace-id' });
    });
  });

  describe('Out-of-Order Events', () => {
    it('keeps trace until last child ends when root ends first', async () => {
      // Start root span
      const rootSpan = createMockSpan({
        id: 'root-span-oOO',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: rootSpan });

      // Start child span
      const childSpan = createMockSpan({
        id: 'child-span-oOO',
        name: 'child-step',
        type: SpanType.GENERIC,
        isRoot: false,
        attributes: { stepId: 'child-step' },
      });
      childSpan.traceId = rootSpan.traceId;
      childSpan.parentSpanId = rootSpan.id;

      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: childSpan });

      // End root BEFORE child ends (out-of-order end sequence)
      rootSpan.endTime = new Date();
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: rootSpan });

      // Now end child
      childSpan.endTime = new Date();
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: childSpan });

      // Both Braintrust spans should be ended (root then child)
      expect(mockSpan.end).toHaveBeenCalledTimes(2);

      // Shutdown should not end anything further (cleanup already done)
      await exporter.shutdown();
      expect(mockSpan.end).toHaveBeenCalledTimes(2);
    });

    it('allows starting new child after root ended if another child is still active', async () => {
      // Start root span
      const rootSpan = createMockSpan({
        id: 'root-span-keepalive',
        name: 'root-agent',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      });

      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: rootSpan });

      // Start first child to keep the trace alive
      const childA = createMockSpan({
        id: 'child-A',
        name: 'child-A',
        type: SpanType.GENERIC,
        isRoot: false,
        attributes: { stepId: 'A' },
      });
      childA.traceId = rootSpan.traceId;
      childA.parentSpanId = rootSpan.id;
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: childA });

      // End root while childA is still active
      rootSpan.endTime = new Date();
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: rootSpan });

      // Start another child AFTER root has ended
      const childB = createMockSpan({
        id: 'child-B',
        name: 'child-B',
        type: SpanType.GENERIC,
        isRoot: false,
        attributes: { stepId: 'B' },
      });
      childB.traceId = rootSpan.traceId;
      childB.parentSpanId = rootSpan.id;
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: childB });

      // Finish both children
      childA.endTime = new Date();
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: childA });

      childB.endTime = new Date();
      await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: childB });

      // Ends: root, childA, childB
      expect(mockSpan.end).toHaveBeenCalledTimes(3);

      // Shutdown should not end anything further
      await exporter.shutdown();
      expect(mockSpan.end).toHaveBeenCalledTimes(3);
    });
  });

  describe('onScoreEvent', () => {
    const baseScore = {
      scoreId: 'score-1',
      timestamp: new Date(),
      traceId: 'trace-1',
      spanId: 'span-1',
      scorerId: 'accuracy',
      scorerName: 'Accuracy',
      scoreSource: 'live',
      score: 0.9,
      reason: 'good',
      metadata: { sessionId: 's-1' },
    };

    it('forwards score events to logger.logFeedback keyed by spanId', async () => {
      mockLogger.logFeedback = vi.fn();
      mockInitLogger.mockResolvedValue(mockLogger);

      await exporter.onScoreEvent({ type: 'score', score: { ...baseScore } } as any);

      expect(mockLogger.logFeedback).toHaveBeenCalledTimes(1);
      const arg = mockLogger.logFeedback.mock.calls[0][0];
      expect(arg).toMatchObject({
        id: 'span-1',
        scores: { Accuracy: 0.9 },
        comment: 'good',
        source: 'external',
      });
      expect(arg.metadata).toMatchObject({ scorerId: 'accuracy', scoreSource: 'live', sessionId: 's-1' });
    });

    it('falls back to traceId when spanId is missing', async () => {
      mockLogger.logFeedback = vi.fn();
      mockInitLogger.mockResolvedValue(mockLogger);

      await exporter.onScoreEvent({
        type: 'score',
        score: { ...baseScore, spanId: undefined },
      } as any);

      expect(mockLogger.logFeedback).toHaveBeenCalledWith(expect.objectContaining({ id: 'trace-1' }));
    });

    it('skips when both spanId and traceId are missing', async () => {
      mockLogger.logFeedback = vi.fn();

      await exporter.onScoreEvent({
        type: 'score',
        score: { ...baseScore, spanId: undefined, traceId: undefined },
      } as any);

      expect(mockLogger.logFeedback).not.toHaveBeenCalled();
    });
  });
});

// ==============================================================================
// Tests: braintrustLogger Parameter
// ==============================================================================
// These tests verify the braintrustLogger parameter integration works correctly.

describe('BraintrustExporter with braintrustLogger parameter', () => {
  let mockLogger: any;
  let mockExternalSpan: any;

  beforeEach(() => {
    vi.clearAllMocks();

    // Set up mock logger
    mockLogger = {
      startSpan: vi.fn(),
      logFeedback: vi.fn(),
    };

    // Set up mock external span (simulating logger.traced() or Eval context)
    mockExternalSpan = {
      id: 'external-span-id',
      startSpan: vi.fn(),
      log: vi.fn(),
      end: vi.fn(),
    };
  });

  it('should use provided logger when no external span exists', async () => {
    // Set up mock span that will be returned
    const mockSpan = {
      startSpan: vi.fn(),
      log: vi.fn(),
      end: vi.fn(),
    };
    mockSpan.startSpan.mockReturnValue(mockSpan);
    mockLogger.startSpan.mockReturnValue(mockSpan);

    // Create exporter with braintrustLogger parameter
    const config: BraintrustExporterConfig = {
      braintrustLogger: mockLogger,
    };
    const exporter = new TestBraintrustExporter(config);

    // Verify initLogger was NOT called (because braintrustLogger is provided)
    const mockInitLogger = vi.mocked(initLogger);
    expect(mockInitLogger).not.toHaveBeenCalled();

    // Create and export a root span
    const rootSpan = createMockSpan({
      id: 'root-span-id',
      name: 'root-agent',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: { agentId: 'test-agent' },
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: rootSpan,
    });

    // Verify the provided logger was used to create the span
    // Data properties are passed via the event parameter
    expect(mockLogger.startSpan).toHaveBeenCalledWith({
      spanId: 'root-span-id',
      name: 'root-agent',
      type: 'task',
      startTime: rootSpan.startTime.getTime() / 1000,
      // Roots pin rootSpanId to the Mastra trace ID with no span parents
      parentSpanIds: { parentSpanIds: [], rootSpanId: rootSpan.traceId },
      event: {
        id: 'root-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'agent_run',
          agentId: 'test-agent',
          'mastra-trace-id': rootSpan.traceId,
        },
      },
    });

    // Verify the trace built off the passed logger
    const traceData = exporter._getTraceData(rootSpan.traceId);
    expect(traceData).toBeDefined();
    expect(traceData.getRoot()).toBe(mockLogger);
  });

  it('accepts a structurally compatible logger and span', async () => {
    const spanStart = vi.fn(() => span);
    const spanLog = vi.fn();
    const spanEnd = vi.fn(() => 0);
    const span: BraintrustSpan = {
      id: 'structural-span-id',
      startSpan: spanStart,
      log: spanLog,
      end: spanEnd,
    };
    const loggerStart = vi.fn(() => span);
    const loggerFeedback = vi.fn();
    const logger: BraintrustLogger = {
      startSpan: loggerStart,
      logFeedback: loggerFeedback,
    };
    const exporter = new TestBraintrustExporter({ braintrustLogger: logger });
    const rootSpan = createMockSpan({
      id: 'structural-root-id',
      name: 'structural-root',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: {},
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: rootSpan,
    });
    await exporter.onScoreEvent({
      type: 'score',
      score: {
        scoreId: 'structural-score-id',
        timestamp: new Date(),
        traceId: rootSpan.traceId,
        spanId: rootSpan.id,
        scorerId: 'structural-scorer',
        score: 1,
      },
    });

    expect(loggerStart).toHaveBeenCalledOnce();
    expect(loggerFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ id: rootSpan.id, scores: { 'structural-scorer': 1 } }),
    );
  });

  it('should attach to external span when detected via currentSpan()', async () => {
    // Mock currentSpan to return an external span (simulating logger.traced() or Eval context)
    const { currentSpan: realCurrentSpan } = await import('braintrust');
    const mockedCurrentSpan = vi.mocked(realCurrentSpan);

    // Set up mock external span
    mockExternalSpan.startSpan.mockReturnValue(mockExternalSpan);
    mockedCurrentSpan.mockReturnValue(mockExternalSpan);

    // Create exporter with braintrustLogger parameter
    const config: BraintrustExporterConfig = {
      braintrustLogger: mockLogger,
    };
    const exporter = new TestBraintrustExporter(config);
    const traceId = 'trace-id';

    // Create a Mastra root span
    const rootSpan = createMockSpan({
      id: 'mastra-span-id',
      name: 'mastra-agent',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: { agentId: 'test-agent' },
      traceId,
    });

    // Export the span - should detect external span and attach to it
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: rootSpan,
    });

    // Verify currentSpan was called to detect external context
    expect(mockedCurrentSpan).toHaveBeenCalled();

    // Verify the external span was used (not the provided logger)
    // Data properties are passed via the event parameter
    expect(mockExternalSpan.startSpan).toHaveBeenCalledWith({
      spanId: 'mastra-span-id',
      name: 'mastra-agent',
      type: 'task',
      startTime: rootSpan.startTime.getTime() / 1000,
      // When attaching to external span, parentSpanIds should be omitted
      // (checked by NOT having parentSpanIds in the call)
      event: {
        id: 'mastra-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'agent_run',
          agentId: 'test-agent',
          'mastra-trace-id': traceId,
        },
      },
    });

    // Verify externalSpan is the root of the trace
    const traceData = exporter._getTraceData(rootSpan.traceId);
    expect(traceData).toBeDefined();
    expect(traceData.getRoot()).toBe(mockExternalSpan);
  });

  it('should use configured currentSpan resolver before the package currentSpan fallback', async () => {
    const { currentSpan: realCurrentSpan } = await import('braintrust');
    const mockedCurrentSpan = vi.mocked(realCurrentSpan);

    mockExternalSpan.startSpan.mockReturnValue(mockExternalSpan);
    mockedCurrentSpan.mockReturnValue(undefined as any);

    const config: BraintrustExporterConfig = {
      braintrustLogger: mockLogger,
      currentSpan: vi.fn(() => mockExternalSpan),
    };
    const exporter = new TestBraintrustExporter(config);
    const rootSpan = createMockSpan({
      id: 'configured-current-span-root',
      name: 'configured-current-span-agent',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: { agentId: 'test-agent' },
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: rootSpan,
    });

    expect(config.currentSpan).toHaveBeenCalled();
    expect(mockedCurrentSpan).not.toHaveBeenCalled();
    expect(mockExternalSpan.startSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        spanId: 'configured-current-span-root',
        name: 'configured-current-span-agent',
      }),
    );

    const traceData = exporter._getTraceData(rootSpan.traceId);
    expect(traceData.getRoot()).toBe(mockExternalSpan);
  });

  it('should nest child spans correctly with external parent', async () => {
    // Mock currentSpan to return an external span
    const { currentSpan: realCurrentSpan } = await import('braintrust');
    const mockedCurrentSpan = vi.mocked(realCurrentSpan);

    // Set up mock external span with child span support
    const mockChildSpan = {
      startSpan: vi.fn(),
      log: vi.fn(),
      end: vi.fn(),
    };
    mockChildSpan.startSpan.mockReturnValue(mockChildSpan); // Allow nested spans
    mockExternalSpan.startSpan.mockReturnValue(mockChildSpan);
    mockedCurrentSpan.mockReturnValue(mockExternalSpan);

    // Create exporter with braintrustLogger parameter
    const config: BraintrustExporterConfig = {
      braintrustLogger: mockLogger,
    };
    const exporter = new TestBraintrustExporter(config);
    const traceId = 'trace-id';

    // Create parent and child Mastra spans
    const parentSpan = createMockSpan({
      id: 'parent-span-id',
      name: 'parent-agent',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: { agentId: 'parent-agent' },
      traceId,
    });

    const childSpan = createMockSpan({
      id: 'child-span-id',
      name: 'child-tool',
      type: SpanType.TOOL_CALL,
      isRoot: false,
      attributes: { toolId: 'calculator' },
      traceId,
    });
    childSpan.parentSpanId = parentSpan.id;

    // Export parent span (should attach to external span)
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: parentSpan,
    });

    // Export child span (should nest inside parent)
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: childSpan,
    });

    // Verify parent was attached to external span without parentSpanIds
    // Data properties are passed via the event parameter
    expect(mockExternalSpan.startSpan).toHaveBeenCalledWith({
      spanId: 'parent-span-id',
      name: 'parent-agent',
      type: 'task',
      startTime: parentSpan.startTime.getTime() / 1000,
      event: {
        id: 'parent-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'agent_run',
          agentId: 'parent-agent',
          'mastra-trace-id': traceId,
        },
      },
    });

    // Verify child span was created WITHOUT parentSpanIds
    // In external contexts, the startSpan() chain handles parent-child relationships
    // Data properties are passed via the event parameter
    expect(mockChildSpan.startSpan).toHaveBeenCalledWith({
      spanId: 'child-span-id',
      name: 'child-tool',
      type: 'tool',
      startTime: childSpan.startTime.getTime() / 1000,
      // No parentSpanIds in external context - startSpan() chain handles relationships
      event: {
        id: 'child-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'tool_call',
          toolId: 'calculator',
          'mastra-trace-id': traceId,
        },
      },
    });
  });

  it('should properly nest multiple levels of spans in external context via startSpan() chain', async () => {
    // This test verifies that in external contexts:
    // 1. Each span's startSpan() is called on the correct parent (not always the external span)
    // 2. No parentSpanIds is passed (startSpan() chain handles relationships)
    // 3. The span hierarchy is: external -> agent -> llm -> tool

    const { currentSpan: realCurrentSpan } = await import('braintrust');
    const mockedCurrentSpan = vi.mocked(realCurrentSpan);

    // Create mock spans for each level with tracking of which span called startSpan
    const mockToolSpan = {
      startSpan: vi.fn(),
      log: vi.fn(),
      end: vi.fn(),
    };

    const mockLlmSpan = {
      startSpan: vi.fn().mockReturnValue(mockToolSpan),
      log: vi.fn(),
      end: vi.fn(),
    };

    const mockAgentSpan = {
      startSpan: vi.fn().mockReturnValue(mockLlmSpan),
      log: vi.fn(),
      end: vi.fn(),
    };

    // External span (from Eval or logger.traced())
    const mockExternalSpan = {
      id: 'external-span-id',
      startSpan: vi.fn().mockReturnValue(mockAgentSpan),
      log: vi.fn(),
      end: vi.fn(),
    };

    mockedCurrentSpan.mockReturnValue(mockExternalSpan as any);

    const config: BraintrustExporterConfig = {
      braintrustLogger: mockLogger,
      logLevel: 'debug',
    };
    const exporter = new TestBraintrustExporter(config);
    const traceId = 'trace-id';

    // Create Mastra span hierarchy: agent -> llm -> tool
    const agentSpan = createMockSpan({
      id: 'agent-span-id',
      name: 'test-agent',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: { agentId: 'test-agent' },
      traceId,
    });

    const llmSpan = createMockSpan({
      id: 'llm-span-id',
      name: 'gpt-4-call',
      type: SpanType.MODEL_GENERATION,
      isRoot: false,
      attributes: { model: 'gpt-4' },
      traceId,
    });
    llmSpan.parentSpanId = agentSpan.id;

    const toolSpan = createMockSpan({
      id: 'tool-span-id',
      name: 'calculator',
      type: SpanType.TOOL_CALL,
      isRoot: false,
      attributes: { toolId: 'calc' },
      traceId,
    });
    toolSpan.parentSpanId = llmSpan.id;

    // Export spans in order
    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: agentSpan,
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: llmSpan,
    });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: toolSpan,
    });

    // Verify the startSpan() chain:
    // Data properties are passed via the event parameter

    // 1. Agent span should be created on the EXTERNAL span
    expect(mockExternalSpan.startSpan).toHaveBeenCalledTimes(1);
    expect(mockExternalSpan.startSpan).toHaveBeenCalledWith({
      spanId: 'agent-span-id',
      name: 'test-agent',
      type: 'task',
      startTime: agentSpan.startTime.getTime() / 1000,
      // No parentSpanIds in external context
      event: {
        id: 'agent-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'agent_run',
          agentId: 'test-agent',
          'mastra-trace-id': traceId,
        },
      },
    });

    // 2. LLM span should be created on the AGENT span (not external)
    expect(mockAgentSpan.startSpan).toHaveBeenCalledTimes(1);
    expect(mockAgentSpan.startSpan).toHaveBeenCalledWith({
      spanId: 'llm-span-id',
      name: 'gpt-4-call',
      type: 'llm',
      startTime: llmSpan.startTime.getTime() / 1000,
      event: {
        id: 'llm-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'model_generation',
          model: 'gpt-4',
          'mastra-trace-id': traceId,
        },
      },
    });

    // 3. Tool span should be created on the LLM span (not agent, not external)
    expect(mockLlmSpan.startSpan).toHaveBeenCalledTimes(1);
    expect(mockLlmSpan.startSpan).toHaveBeenCalledWith({
      spanId: 'tool-span-id',
      name: 'calculator',
      type: 'tool',
      startTime: toolSpan.startTime.getTime() / 1000,
      event: {
        id: 'tool-span-id', // Row ID for logFeedback() compatibility
        metadata: {
          spanType: 'tool_call',
          toolId: 'calc',
          'mastra-trace-id': traceId,
        },
      },
    });

    // Verify trace is external
    const traceData = exporter._getTraceData(agentSpan.traceId);

    // Verify spans are stored correctly in spanData.spans
    // This proves getBraintrustParent() can find the right parent for each child
    expect(traceData.activeSpanCount()).toBe(3);
    // getSpan() returns BraintrustSpanData, access .span for the underlying Braintrust Span
    expect(traceData.getSpan({ spanId: 'agent-span-id' })?.span).toBe(mockAgentSpan);
    expect(traceData.getSpan({ spanId: 'llm-span-id' })?.span).toBe(mockLlmSpan);
    expect(traceData.getSpan({ spanId: 'tool-span-id' })?.span).toBe(mockToolSpan);

    // The key proof of correct nesting:
    // - mockAgentSpan was returned by mockExternalSpan.startSpan()
    // - mockLlmSpan was returned by mockAgentSpan.startSpan()
    // - mockToolSpan was returned by mockLlmSpan.startSpan()
    // So when we verify mockAgentSpan.startSpan was called (not mockExternalSpan),
    // it proves getBraintrustParent() returned mockAgentSpan (not external),
    // which means it correctly looked up the agent span from spanData.spans
  });
});

describe('BraintrustExporter flush and shutdown', () => {
  // Braintrust's SDK only enqueues rows; flush()/shutdown() must wait for its background logger.
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
      resolve = r;
    });
    return { promise, resolve };
  }

  async function settled(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(() => {
      done = true;
    });
    await new Promise(r => setImmediate(r));
    return done;
  }

  let mockSpan: any;
  let mockLogger: any;

  beforeEach(() => {
    vi.clearAllMocks();
    // Earlier suites leave currentSpan() returning an ambient span
    vi.mocked(currentSpan).mockReturnValue(undefined as any);
    mockSpan = { id: 'mockSpan', startSpan: vi.fn(), log: vi.fn(), end: vi.fn() };
    mockSpan.startSpan.mockReturnValue(mockSpan);
    mockLogger = {
      startSpan: vi.fn().mockReturnValue(mockSpan),
      logFeedback: vi.fn(),
      flush: vi.fn(),
    };
  });

  it('flush() waits for the logger flush to finish', async () => {
    const gate = deferred();
    mockLogger.flush.mockReturnValue(gate.promise);
    const exporter = new TestBraintrustExporter({ braintrustLogger: mockLogger });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: createMockSpan({
        id: 'root',
        name: 'root',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      }),
    });

    const flushing = exporter.flush();
    expect(await settled(flushing)).toBe(false);
    expect(mockLogger.flush).toHaveBeenCalledTimes(1);

    gate.resolve();
    await flushing;
  });

  it('flush() waits for the lazily created logger', async () => {
    const gate = deferred();
    mockLogger.flush.mockReturnValue(gate.promise);
    vi.mocked(initLogger).mockResolvedValue(mockLogger);
    const exporter = new TestBraintrustExporter({ apiKey: 'test-api-key' });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: createMockSpan({
        id: 'root',
        name: 'root',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      }),
    });

    const flushing = exporter.flush();
    expect(await settled(flushing)).toBe(false);

    gate.resolve();
    await flushing;
    expect(mockLogger.flush).toHaveBeenCalledTimes(1);
  });

  it('shutdown() flushes after writing abort rows for open spans', async () => {
    const gate = deferred();
    mockLogger.flush.mockReturnValue(gate.promise);
    const exporter = new TestBraintrustExporter({ braintrustLogger: mockLogger });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: createMockSpan({
        id: 'root',
        name: 'root',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      }),
    });

    const stopping = exporter.shutdown();
    expect(await settled(stopping)).toBe(false);

    expect(mockSpan.log).toHaveBeenCalledWith(expect.objectContaining({ error: 'Observability is shutting down.' }));
    expect(mockSpan.end).toHaveBeenCalled();
    expect(mockLogger.flush).toHaveBeenCalledTimes(1);
    expect(mockLogger.flush.mock.invocationCallOrder[0]).toBeGreaterThan(mockSpan.end.mock.invocationCallOrder[0]);

    gate.resolve();
    await stopping;
  });

  it('ends a span at its end time, with no abort row, when the end of the span is dropped', async () => {
    const exporter = new TestBraintrustExporter({ braintrustLogger: mockLogger });
    const exportedSpan = createMockSpan({
      id: 'root',
      name: 'root',
      type: SpanType.AGENT_RUN,
      isRoot: true,
      attributes: {},
    });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan });

    const endTime = new Date('2024-01-15T10:00:01.000Z');
    await exporter.onSpanFilteredEvent({
      type: 'span_filtered',
      traceId: exportedSpan.traceId,
      spanId: exportedSpan.id,
      endTime,
    });
    await exporter.shutdown();

    expect(mockSpan.end).toHaveBeenCalledTimes(1);
    expect(mockSpan.end).toHaveBeenCalledWith({ endTime: endTime.getTime() / 1000 });
    expect(mockSpan.log).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.anything() }));
  });

  it('flush() waits for the ambient external span', async () => {
    const gate = deferred();
    const mockExternalSpan = {
      id: 'external-span-id',
      startSpan: vi.fn().mockReturnValue(mockSpan),
      log: vi.fn(),
      end: vi.fn(),
      flush: vi.fn().mockReturnValue(gate.promise),
    };
    vi.mocked(currentSpan).mockReturnValue(mockExternalSpan as any);
    const exporter = new TestBraintrustExporter({ braintrustLogger: mockLogger });

    await exporter.exportTracingEvent({
      type: TracingEventType.SPAN_STARTED,
      exportedSpan: createMockSpan({
        id: 'root',
        name: 'root',
        type: SpanType.AGENT_RUN,
        isRoot: true,
        attributes: {},
      }),
    });

    const flushing = exporter.flush();
    expect(await settled(flushing)).toBe(false);
    expect(mockExternalSpan.flush).toHaveBeenCalledTimes(1);

    gate.resolve();
    await flushing;

    // Later flushes keep covering the same ambient span
    await exporter.flush();
    expect(mockExternalSpan.flush).toHaveBeenCalledTimes(2);
  });
});

// Helper function to create mock spans
function createMockSpan({
  id,
  name,
  type,
  isRoot,
  attributes,
  metadata,
  input,
  output,
  errorInfo,
  tags,
  traceId,
  entityName,
  entityId,
  parentSpanId,
}: {
  id: string;
  name: string;
  type: SpanType;
  isRoot: boolean;
  attributes: any;
  metadata?: Record<string, any>;
  input?: any;
  output?: any;
  errorInfo?: any;
  tags?: string[];
  traceId?: string;
  entityName?: string;
  entityId?: string;
  parentSpanId?: string;
}): AnyExportedSpan {
  const mockSpan = {
    id,
    name,
    type,
    attributes,
    metadata,
    input,
    output,
    errorInfo,
    tags,
    entityName,
    entityId,
    startTime: new Date(),
    endTime: undefined,
    traceId: traceId ?? (isRoot ? id : 'parent-trace-id'),
    get isRootSpan() {
      return isRoot;
    },
    parentSpanId: parentSpanId ?? (isRoot ? undefined : 'parent-id'),
    isEvent: false,
  } as AnyExportedSpan;

  return mockSpan;
}
