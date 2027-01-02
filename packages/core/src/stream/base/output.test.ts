import { ReadableStream } from 'node:stream/web';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { MessageList } from '../../agent/message-list';
import { ConsoleLogger } from '../../logger';
import type { Processor, ProcessorStreamWriter } from '../../processors';
import { ChunkFrom } from '../types';
import type { ChunkType } from '../types';
import { MastraModelOutput } from './output';

/**
 * Creates a ReadableStream that emits the given chunks in order.
 */
function createChunkStream<OUTPUT = undefined>(chunks: ChunkType<OUTPUT>[]): ReadableStream<ChunkType<OUTPUT>> {
  return new ReadableStream<ChunkType<OUTPUT>>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

/**
 * Minimal step-finish chunk to populate bufferedSteps before the finish chunk.
 */
function createStepFinishChunk(
  runId: string,
  providerMetadata?: Record<string, unknown>,
  usageOverride?: Record<string, unknown>,
): ChunkType {
  return {
    type: 'step-finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: 'step-1',
      output: {
        steps: [],
        usage: usageOverride ?? { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
      stepResult: {
        reason: 'stop',
        warnings: [],
        isContinued: false,
      },
      metadata: providerMetadata ? { providerMetadata } : {},
      messages: { nonUser: [], all: [] },
      providerMetadata,
    },
  } as ChunkType;
}

/**
 * Minimal finish chunk for the outer MastraModelOutput.
 */
function createFinishChunk(
  runId: string,
  providerMetadata?: Record<string, unknown>,
  usageOverride?: Record<string, unknown>,
): ChunkType {
  return {
    type: 'finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: 'finish-1',
      output: {
        steps: [],
        usage: usageOverride ?? { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
      stepResult: {
        reason: 'stop',
        warnings: [],
        isContinued: false,
      },
      metadata: {},
      providerMetadata,
      messages: { nonUser: [], all: [] },
    },
  } as ChunkType;
}

function createTextDeltaChunk(runId: string, text: string): ChunkType {
  return {
    type: 'text-delta',
    runId,
    from: ChunkFrom.AGENT,
    payload: { id: 'text-1', text },
  } as ChunkType;
}

/**
 * Minimal goal evaluation chunk. `pending: true` marks an in-progress judge
 * update. `shouldContinue` mirrors the goal gate's continuation decision:
 * `true` on evaluations that loop into another judged iteration, `false` on
 * terminal evaluations.
 */
function createGoalChunk(
  runId: string,
  { pending, shouldContinue }: { pending?: boolean; shouldContinue?: boolean } = {},
): ChunkType {
  return {
    type: 'goal',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      objective: 'test objective',
      iteration: 1,
      maxRuns: 5,
      passed: shouldContinue === false,
      status: shouldContinue === false ? 'done' : 'active',
      results: [],
      duration: 0,
      timedOut: false,
      maxRunsReached: false,
      suppressFeedback: false,
      ...(shouldContinue !== undefined ? { shouldContinue } : {}),
      ...(pending ? { pending: true } : {}),
    },
  } as ChunkType;
}

/** Tool-call chunk for a completed (non-streaming) tool invocation. */
function createToolCallChunk(runId: string, toolCallId: string): ChunkType {
  return {
    type: 'tool-call',
    runId,
    from: ChunkFrom.AGENT,
    payload: { toolCallId, toolName: 'searchTool', args: { q: 'x' } },
  } as ChunkType;
}

/** Tool-result chunk matching a prior tool-call. */
function createToolResultChunk(runId: string, toolCallId: string): ChunkType {
  return {
    type: 'tool-result',
    runId,
    from: ChunkFrom.AGENT,
    payload: { toolCallId, toolName: 'searchTool', result: { hits: 3 } },
  } as ChunkType;
}

describe('MastraModelOutput', () => {
  describe('onFinishSettled', () => {
    const settle = async (hooks: { onFinish?: () => void; onFinishComplete?: () => Promise<void> }) => {
      const runId = 'finish-settled';
      const onFinishSettled = vi.fn();
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createTextDeltaChunk(runId, 'hello'),
          createStepFinishChunk(runId),
          createFinishChunk(runId),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId, onFinish: hooks.onFinish },
        onFinishComplete: hooks.onFinishComplete,
        onFinishSettled,
      });
      await output.consumeStream().catch(() => {});
      return onFinishSettled;
    };

    it('reports a finished lifecycle once, without an error', async () => {
      expect(await settle({})).toHaveBeenCalledExactlyOnceWith();
    });

    it('reports an onFinish that throws', async () => {
      const settled = await settle({
        onFinish: () => {
          throw new Error('onFinish failed');
        },
      });
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'onFinish failed' }));
    });

    const settleBeforeFinish = async (
      stream: ReadableStream<ChunkType>,
      options: { onStepFinish?: () => void } = {},
      read: (output: MastraModelOutput) => Promise<unknown> = output => output.consumeStream(),
    ) => {
      const onFinishSettled = vi.fn();
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId: 'settle-early', ...options },
        onFinishSettled,
      });
      await read(output).catch(() => {});
      await vi.waitFor(() => expect(onFinishSettled).toHaveBeenCalled());
      return onFinishSettled;
    };

    it('reports a transform that throws on a chunk before finish', async () => {
      const runId = 'settle-early';
      const settled = await settleBeforeFinish(
        createChunkStream([createTextDeltaChunk(runId, 'hi'), createStepFinishChunk(runId), createFinishChunk(runId)]),
        {
          onStepFinish: () => {
            throw new Error('step hook failed');
          },
        },
      );
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'step hook failed' }));
    });

    it('reports a source stream that errors before finish', async () => {
      const runId = 'settle-early';
      const stream = new ReadableStream<ChunkType>({
        start(controller) {
          controller.enqueue(createTextDeltaChunk(runId, 'hi'));
          controller.error(new Error('source failed'));
        },
      });
      const settled = await settleBeforeFinish(stream);
      expect(settled).toHaveBeenCalledOnce();
      expect(settled.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    it('reports a consumer that cancels the stream before finish', async () => {
      const runId = 'settle-early';
      const stream = new ReadableStream<ChunkType>({
        start(controller) {
          controller.enqueue(createTextDeltaChunk(runId, 'hi'));
        },
      });
      const settled = await settleBeforeFinish(stream, {}, async output => {
        const reader = output._getBaseStream().getReader();
        await reader.read();
        await reader.cancel(new Error('consumer left'));
      });
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'consumer left' }));
    });

    it('reports a stream that ends without finish', async () => {
      const runId = 'settle-early';
      const settled = await settleBeforeFinish(
        createChunkStream([createTextDeltaChunk(runId, 'hi'), createStepFinishChunk(runId)]),
      );
      expect(settled).toHaveBeenCalledOnce();
      expect(settled.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    it('reports a throw after onFinish, outside the output processors', async () => {
      const settled = await settle({
        onFinishComplete: async () => {
          throw new Error('cleanup failed');
        },
      });
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'cleanup failed' }));
    });
  });

  it('completes finish hooks after a non-structured error with an early result promise', async () => {
    const runId = 'non-structured-error';
    const error = new Error('boom');
    const onFinish = vi.fn();
    const onFinishComplete = vi.fn();
    const output = new MastraModelOutput({
      model: { modelId: 'test-model', provider: 'test', version: 'v3' },
      stream: createChunkStream([
        createTextDeltaChunk(runId, 'hello'),
        createStepFinishChunk(runId),
        { type: 'error', runId, from: ChunkFrom.AGENT, payload: { error } },
        createFinishChunk(runId),
      ]),
      messageList: new MessageList({ threadId: 'test-thread' }),
      messageId: 'msg-1',
      options: { runId, onFinish },
      onFinishComplete,
    });
    const request = output.request.catch(error => error);
    const chunks = [];
    for await (const chunk of output.fullStream) chunks.push(chunk);

    expect(chunks.map(chunk => chunk.type)).toEqual(['text-delta', 'step-finish', 'error', 'finish']);
    expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([expect.objectContaining({ payload: { error } })]);
    expect(await request).toBe(error);
    expect(onFinish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ finishReason: 'error', error, object: undefined }),
      expect.anything(),
    );
    expect(onFinishComplete).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'length', 'content-filter'] as const)(
    'completes finish hooks after a structured error with an early result promise (%s)',
    async reason => {
      const runId = `structured-error-${reason}`;
      const onFinish = vi.fn();
      const onFinishComplete = vi.fn();
      const finish = createFinishChunk(runId);
      if (finish.type === 'finish') finish.payload.stepResult.reason = reason;
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([createTextDeltaChunk(runId, 'not JSON'), createStepFinishChunk(runId), finish]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          isLLMExecutionStep: true,
          resolveFinalPromises: true,
          structuredOutput: { schema: z.object({ name: z.string() }) },
          onFinish,
        },
        onFinishComplete,
      });
      const request = output.request.catch(error => error);
      const object = output.object.catch(error => error);
      const chunks = [];
      for await (const chunk of output.fullStream) chunks.push(chunk);

      const errorId = reason === 'stop' ? 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED' : 'STRUCTURED_OUTPUT_TRUNCATED';
      expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([
        expect.objectContaining({ payload: { error: expect.objectContaining({ id: errorId }) } }),
      ]);
      expect(chunks.at(-1)?.type).toBe('finish');
      expect(await request).toBeInstanceOf(Error);
      expect(await object).toMatchObject({ id: errorId });
      expect(onFinish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          finishReason: 'error',
          error: expect.objectContaining({ id: errorId }),
          object: undefined,
        }),
        expect.anything(),
      );
      expect(onFinishComplete).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])('uses the configured logger or preserves the default (injected: %s)', async injectLogger => {
    const logger = new ConsoleLogger({ level: 'debug' });
    vi.spyOn(logger, 'child').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const runId = 'logger-run';
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createTextDeltaChunk(runId, '[1,2,3]'),
          { type: 'text-end', runId, from: ChunkFrom.AGENT, payload: { id: 'text-1' } },
          createStepFinishChunk(runId),
          createFinishChunk(runId),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          ...(injectLogger ? { logger } : {}),
          isLLMExecutionStep: true,
          structuredOutput: { schema: z.object({ name: z.string() }), errorStrategy: 'warn' },
        },
      });

      const chunks = [];
      for await (const chunk of output.fullStream) chunks.push(chunk);
      expect(chunks.some(chunk => chunk.type === 'error')).toBe(false);

      if (injectLogger) {
        expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Structured output validation failed'));
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
      expect(error).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleWarn.mockRestore();
      consoleError.mockRestore();
    }
  });

  describe('array structured output with elements completed in place', () => {
    const createArrayOutput = () => {
      const runId = 'array-run';
      return new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createTextDeltaChunk(runId, '{"elements":'),
          createTextDeltaChunk(runId, '[{"a":1'),
          createTextDeltaChunk(runId, ',"b":2}'),
          createTextDeltaChunk(runId, ',{"a":2,"b":4}'),
          createTextDeltaChunk(runId, ']}'),
          { type: 'text-end', runId, from: ChunkFrom.AGENT, payload: { id: 'text-1' } },
          createStepFinishChunk(runId),
          createFinishChunk(runId),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          isLLMExecutionStep: true,
          structuredOutput: { schema: z.array(z.object({ a: z.number(), b: z.number() })) },
        },
      });
    };
    const expected = [
      { a: 1, b: 2 },
      { a: 2, b: 4 },
    ];

    it('textStream matches the final object', async () => {
      const output = createArrayOutput();
      let text = '';
      for await (const chunk of output.textStream) text += chunk;
      expect(text).toBe(JSON.stringify(expected));
      expect(await output.object).toEqual(expected);
    });

    it('elementStream publishes only completed elements', async () => {
      const output = createArrayOutput();
      const elements = [];
      for await (const element of output.elementStream) elements.push(element);
      expect(elements).toEqual(expected);
    });
  });

  describe('writer in output processors (outer context)', () => {
    it('should pass a defined writer to processOutputResult', async () => {
      let receivedWriter: ProcessorStreamWriter | undefined;

      const processor: Processor = {
        id: 'writer-capture',
        name: 'Writer Capture',
        processOutputResult: async ({ messages, writer }) => {
          receivedWriter = writer;
          return messages;
        },
      };

      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      // Add a response message so the processor has something to work with
      messageList.add(
        {
          id: 'msg-1',
          role: 'assistant',
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'hello' }] },
          createdAt: new Date(),
        },
        'response',
      );

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          outputProcessors: [processor],
          // isLLMExecutionStep is NOT set — this is the outer context
        },
      });

      await output.consumeStream();

      expect(receivedWriter).toBeDefined();
      expect(typeof receivedWriter!.custom).toBe('function');
    });

    it('should deliver custom chunks emitted via writer before the finish chunk', async () => {
      const processor: Processor = {
        id: 'custom-emitter',
        name: 'Custom Emitter',
        processOutputResult: async ({ messages, writer }) => {
          await writer!.custom({ type: 'data-moderation', data: { flagged: true } });
          return messages;
        },
      };

      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      messageList.add(
        {
          id: 'msg-1',
          role: 'assistant',
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'hello' }] },
          createdAt: new Date(),
        },
        'response',
      );

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          outputProcessors: [processor],
        },
      });

      // Collect all chunks from the fullStream
      const chunks: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        chunks.push(chunk);
      }

      const customChunk = chunks.find(c => c.type === 'data-moderation');
      const finishIndex = chunks.findIndex(c => c.type === 'finish');
      const customIndex = chunks.findIndex(c => c.type === 'data-moderation');

      expect(customChunk).toBeDefined();
      expect((customChunk as any).data).toEqual({ flagged: true });
      // Custom chunk should appear before the finish chunk
      expect(customIndex).toBeLessThan(finishIndex);
    });

    it('should include traceId and spanId in the final stream result when tracing context exists', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);
      const agentRunSpan = {
        id: 'mastra-agent-span-id',
        externalTraceId: 'mastra-trace-id',
        isInternal: false,
        isValid: true,
      };
      const workflowStepSpan = {
        id: 'mastra-workflow-step-span-id',
        externalTraceId: 'mastra-trace-id',
        isInternal: true,
        isValid: true,
        parent: agentRunSpan,
      };
      const modelGenerationSpan = {
        id: 'mastra-model-span-id',
        externalTraceId: 'mastra-trace-id',
        isInternal: false,
        isValid: true,
        parent: workflowStepSpan,
      };
      const modelStepSpan = {
        id: 'mastra-model-step-span-id',
        externalTraceId: 'mastra-trace-id',
        isInternal: false,
        isValid: true,
        parent: modelGenerationSpan,
      };

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          tracingContext: {
            currentSpan: modelStepSpan,
          } as any,
        },
      });

      await output.consumeStream();
      const result = await output.getFullOutput();

      expect(result.traceId).toBe('mastra-trace-id');
      expect(result.spanId).toBe('mastra-agent-span-id');
    });

    it('should include traceId on fullStream chunks when tracing context exists, except custom data chunks', async () => {
      const runId = 'test-run';
      const stream = createChunkStream([
        { type: 'data-progress', data: { percent: 50 } } as unknown as ChunkType,
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          tracingContext: {
            currentSpan: { id: 'mastra-agent-span-id', externalTraceId: 'mastra-trace-id', isValid: true },
          } as any,
        },
      });

      const chunks: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        chunks.push(chunk);
      }

      const dataChunk = chunks.find(c => c.type === 'data-progress');
      expect(dataChunk).toEqual({ type: 'data-progress', data: { percent: 50 } });

      const mastraChunks = chunks.filter(c => c.type !== 'data-progress');
      expect(mastraChunks.length).toBeGreaterThan(0);
      for (const chunk of mastraChunks) {
        expect(chunk.traceId).toBe('mastra-trace-id');
      }
    });

    it('should not add traceId to fullStream chunks when tracing is disabled', async () => {
      const runId = 'test-run';
      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const chunks: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        chunks.push(chunk);
      }

      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(chunk).not.toHaveProperty('traceId');
      }
    });

    it('should resolve top-level finish providerMetadata on the final output', async () => {
      const runId = 'test-run';
      const providerMetadata = {
        anthropic: {
          cacheReadInputTokens: 94,
          cacheCreationInputTokens: 6,
        },
      };
      const messageList = new MessageList({ threadId: 'test-thread' });

      messageList.add(
        {
          id: 'msg-1',
          role: 'assistant',
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'hello' }] },
          createdAt: new Date(),
        },
        'response',
      );

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId, providerMetadata)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
        },
      });

      await output.consumeStream();

      expect(await output.providerMetadata).toEqual(providerMetadata);
    });

    it('should propagate arbitrary finish providerMetadata to steps and onFinish', async () => {
      const runId = 'test-run';
      const providerMetadata = {
        customProvider: {
          route: 'priority',
          finishMetrics: {
            latencyMs: 42,
            region: 'us-central1',
          },
        },
      };
      let onFinishPayload: any;
      const messageList = new MessageList({ threadId: 'test-thread' });

      messageList.add(
        {
          id: 'msg-1',
          role: 'assistant',
          content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'hello' }] },
          createdAt: new Date(),
        },
        'response',
      );

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId, providerMetadata)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            onFinishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(await output.providerMetadata).toEqual(providerMetadata);
      expect((await output.steps).at(-1)?.providerMetadata).toEqual(providerMetadata);
      expect(onFinishPayload?.providerMetadata).toEqual(providerMetadata);
    });

    it('exposes the step providerMetadata via _getImmediateProviderMetadata for output-step processors', async () => {
      const runId = 'test-run';
      const providerMetadata = {
        anthropic: { cacheReadInputTokens: 12 },
      };
      const messageList = new MessageList({ threadId: 'test-thread' });

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId, providerMetadata)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      expect(output._getImmediateProviderMetadata()).toEqual(providerMetadata);
    });

    it('surfaces guardrail providerMetadata on a content-filter block where steps is empty', async () => {
      // The RFC scenario: a Bedrock guardrail intervenes, the step finishes with
      // reason "content-filter", the completed-steps array is empty, and the
      // guardrail trace is only reachable through providerMetadata.
      const runId = 'test-run';
      const guardrailTrace = {
        bedrock: {
          trace: {
            guardrail: {
              actionReason: 'Guardrail blocked.',
              inputAssessment: {
                'guardrail-1': {
                  contentPolicy: { filters: [{ type: 'PROMPT_ATTACK', action: 'BLOCKED', confidence: 'HIGH' }] },
                },
              },
            },
          },
        },
      };
      const messageList = new MessageList({ threadId: 'test-thread' });

      const contentFilterFinish = {
        type: 'finish',
        runId,
        from: ChunkFrom.AGENT,
        payload: {
          id: 'finish-1',
          output: {
            steps: [],
            usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          },
          stepResult: {
            reason: 'content-filter',
            warnings: [],
            isContinued: false,
          },
          metadata: {},
          providerMetadata: guardrailTrace,
          messages: { nonUser: [], all: [] },
        },
      } as ChunkType;

      const stream = createChunkStream([contentFilterFinish]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      // No completed step recorded, but the guardrail trace is still surfaced.
      expect(await output.steps).toHaveLength(0);
      expect(output._getImmediateFinishReason()).toBe('content-filter');
      expect(output._getImmediateProviderMetadata()).toEqual(guardrailTrace);
    });

    it('leaves _getImmediateProviderMetadata undefined when the step has no providerMetadata', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      expect(output._getImmediateProviderMetadata()).toBeUndefined();
    });

    it('should merge args from real tool-call into synthetic tool-call when synthetic args are empty', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      const toolCallId = 'tool-1';

      const stream = createChunkStream([
        // Simulate streaming start (creates synthetic later)
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId,
            toolName: 'my-tool',
          },
        },

        // No delta → synthetic will have empty args {}

        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId,
          },
        },

        // Real tool-call arrives with actual args
        {
          type: 'tool-call',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId,
            toolName: 'my-tool',
            args: { query: 'SELECT 1' } as any,
          },
        },

        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      const toolCalls = await output.toolCalls;

      expect(toolCalls.length).toBeGreaterThan(0);
      expect(toolCalls[0].payload.args).toEqual({ query: 'SELECT 1' });
    });

    it('does not emit a synthetic empty-args tool-call when the input stream had no deltas', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      const toolCallId = 'tool-1';

      const stream = createChunkStream([
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool', title: 'My tool' },
        },
        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId },
        },
        {
          type: 'tool-call',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool', args: { query: 'SELECT 1' } as any },
        },
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      const emitted: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        // Snapshot each chunk: a later mutation of an already-emitted chunk must not hide what consumers saw.
        emitted.push(structuredClone(chunk));
      }

      const toolCallChunks = emitted.filter(chunk => chunk.type === 'tool-call');
      expect(toolCallChunks).toHaveLength(1);
      expect(toolCallChunks[0]!.payload).toMatchObject({ args: { query: 'SELECT 1' }, title: 'My tool' });
      expect(emitted.findIndex(chunk => chunk.type === 'tool-call-input-streaming-end')).toBeLessThan(
        emitted.findIndex(chunk => chunk.type === 'tool-call'),
      );
      expect((await output.toolCalls).map(tc => tc.payload.args)).toEqual([{ query: 'SELECT 1' }]);
    });

    it('records an empty-args tool-call at step end when no final tool-call arrives', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      const toolCallId = 'tool-1';

      const stream = createChunkStream([
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool' },
        },
        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId },
        },
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      const toolCalls = await output.toolCalls;
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0]!.payload).toMatchObject({ toolCallId, toolName: 'my-tool', args: {} });
    });

    it('records why streamed args could not be parsed instead of an empty-args call (#32385)', async () => {
      const runId = 'test-run';
      const toolCallId = 'tool-1';
      const argsTextDelta = '{"query":"SELECT secret';
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          {
            type: 'tool-call-input-streaming-start',
            runId,
            from: ChunkFrom.AGENT,
            payload: { toolCallId, toolName: 'my-tool' },
          },
          {
            type: 'tool-call-delta',
            runId,
            from: ChunkFrom.AGENT,
            payload: { toolCallId, toolName: 'my-tool', argsTextDelta },
          },
          { type: 'tool-call-input-streaming-end', runId, from: ChunkFrom.AGENT, payload: { toolCallId } },
          createStepFinishChunk(runId),
          createFinishChunk(runId),
        ] as ChunkType[]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      const [toolCall] = await output.toolCalls;
      expect(toolCall!.payload.args).toBeUndefined();
      expect(toolCall!.payload.argsParseError).toBe(
        `the JSON ended before it was complete, ${argsTextDelta.length} characters received`,
      );
    });

    it('records streamed args once at step end when no final tool-call arrives', async () => {
      const runId = 'test-run';
      const toolCallId = 'tool-1';

      const stream = createChunkStream([
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool' },
        },
        {
          type: 'tool-call-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool', argsTextDelta: '{"query":' },
        },
        {
          type: 'tool-call-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool', argsTextDelta: '"SELECT 1"}' },
        },
        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId },
        },
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const emitted: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        emitted.push(chunk);
      }

      const toolCallChunks = emitted.filter(c => c.type === 'tool-call');
      expect(toolCallChunks).toHaveLength(1);
      expect(toolCallChunks[0]!.payload).toMatchObject({ toolCallId, args: { query: 'SELECT 1' } });
      expect(emitted.findIndex(c => c.type === 'tool-call')).toBeLessThan(
        emitted.findIndex(c => c.type === 'step-finish'),
      );
      expect((await output.toolCalls).map(tc => tc.payload.args)).toEqual([{ query: 'SELECT 1' }]);
    });

    it('emits a repeated tool-call with the same id only once', async () => {
      const runId = 'test-run';
      const toolCallId = 'tool-1';
      const toolCall = {
        type: 'tool-call',
        runId,
        from: ChunkFrom.AGENT,
        payload: { toolCallId, toolName: 'my-tool', args: { query: 'SELECT 1' } as any },
      } as ChunkType;

      const stream = createChunkStream([
        toolCall,
        structuredClone(toolCall),
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const emitted: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        emitted.push(chunk);
      }

      expect(emitted.filter(c => c.type === 'tool-call')).toHaveLength(1);
      expect(await output.toolCalls).toHaveLength(1);
    });

    it('does not record a pending no-args tool-call when the run bails with a tripwire', async () => {
      const runId = 'test-run';
      const toolCallId = 'tool-1';
      const finish = createFinishChunk(runId) as any;
      finish.payload.stepResult.reason = 'tripwire';

      const stream = createChunkStream([
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId, toolName: 'my-tool' },
        },
        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: { toolCallId },
        },
        finish,
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const emitted: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        emitted.push(chunk);
      }

      expect(emitted.filter(c => c.type === 'tool-call')).toHaveLength(0);
      expect(await output.toolCalls).toHaveLength(0);
    });
  });

  describe('usage raw passthrough', () => {
    it('keeps missing usage counts unknown across multiple steps and finish metadata', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, { inputTokens: 10, outputTokens: 20, totalTokens: 30 }),
        createStepFinishChunk(runId, undefined, { outputTokens: 5 }),
        createFinishChunk(runId, undefined, { inputTokens: 10, outputTokens: 25, totalTokens: 35 }),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.usage).toMatchObject({
        inputTokens: undefined,
        outputTokens: 25,
        totalTokens: undefined,
      });
      expect(finishPayload?.totalUsage).toMatchObject({
        inputTokens: undefined,
        outputTokens: 25,
        totalTokens: undefined,
      });
      await expect(output.usage).resolves.toMatchObject({
        inputTokens: undefined,
        outputTokens: 25,
        totalTokens: undefined,
      });
      await expect(output.totalUsage).resolves.toMatchObject({
        inputTokens: undefined,
        outputTokens: 25,
        totalTokens: undefined,
      });
    });

    it('keeps a missing count unknown when a later step reports it', async () => {
      const runId = 'test-run';
      let finishPayload: any;
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createStepFinishChunk(runId, undefined, { outputTokens: 20 }),
          createStepFinishChunk(runId, undefined, { inputTokens: 10, outputTokens: 5 }),
          createFinishChunk(runId, undefined, { inputTokens: 10, outputTokens: 25 }),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.totalUsage).toMatchObject({
        inputTokens: undefined,
        outputTokens: 25,
        totalTokens: undefined,
      });
    });

    it('keeps all usage counts unknown when every step omits them', async () => {
      const runId = 'test-run';
      let finishPayload: any;
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createStepFinishChunk(runId, undefined, {}),
          createFinishChunk(runId, undefined, {}),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.usage).toMatchObject({
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      });
      expect(finishPayload?.totalUsage).toMatchObject({
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      });
    });

    it('preserves explicit zero usage as known', async () => {
      const runId = 'test-run';
      let finishPayload: any;
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createStepFinishChunk(runId, undefined, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
          createFinishChunk(runId, undefined, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.totalUsage).toMatchObject({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    });

    it('persists incomplete counters across stream state restoration', () => {
      const runId = 'test-run';
      const original = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      original.updateUsageCount({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
      original.updateUsageCount({ outputTokens: 5 });

      const restored = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
        initialState: original.serializeState(),
      });
      restored.updateUsageCount({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });

      expect(restored.serializeState()).toMatchObject({
        usageCount: { inputTokens: undefined, outputTokens: 28, totalTokens: undefined },
        usageCountMissing: expect.arrayContaining(['inputTokens', 'totalTokens']),
      });
    });

    it('accumulates usage after restoring an empty legacy state', () => {
      const runId = 'test-run';
      const original = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      const legacyState: any = original.serializeState();
      delete legacyState.usageCountMissing;

      const restored = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
        initialState: legacyState,
      });
      restored.updateUsageCount({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });

      expect(restored.serializeState()).toMatchObject({
        usageCount: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        usageCountMissing: [],
      });
    });

    it('fails closed when restoring legacy usage state without completeness metadata', () => {
      const runId = 'test-run';
      const original = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      original.updateUsageCount({
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
        reasoningTokens: 1,
        cachedInputTokens: 2,
        cacheCreationInputTokens: 3,
        cacheCreationInputTokens5m: 4,
        cacheCreationInputTokens1h: 5,
      });
      const legacyState: any = original.serializeState();
      delete legacyState.usageCountMissing;

      const restored = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
        initialState: legacyState,
      });
      restored.updateUsageCount({
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        reasoningTokens: 1,
        cachedInputTokens: 1,
        cacheCreationInputTokens: 1,
        cacheCreationInputTokens5m: 1,
        cacheCreationInputTokens1h: 1,
      });

      expect(restored.serializeState().usageCount).toMatchObject({
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
        reasoningTokens: 2,
        cachedInputTokens: 3,
        cacheCreationInputTokens: 4,
        cacheCreationInputTokens5m: 5,
        cacheCreationInputTokens1h: 6,
      });
    });

    it('marks a pending suspended step as reported when its leg has token counts', async () => {
      const runId = 'test-run';
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([createStepFinishChunk(runId)]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      await output.consumeStream();

      const state = output.serializeState({ usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } });

      expect(state.bufferedSteps).toHaveLength(1);
      expect(state.generationReportedStepCount).toBe(2);
    });

    it('leaves a pending suspended step unreported when its leg has no token counts', async () => {
      const runId = 'test-run';
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        // A retried model call leaves its step without usage, so the leg records no token counts.
        stream: createChunkStream([createStepFinishChunk(runId, undefined, {})]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      await output.consumeStream();

      const state = output.serializeState({ usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } });

      expect(state.bufferedSteps).toHaveLength(1);
      expect(state.generationReportedStepCount).toBe(0);
    });

    it('should expose raw usage in onStepFinish callback', async () => {
      const runId = 'test-run';
      const rawUsage = {
        inputTokens: { total: 12071, noCache: 323, cacheRead: 11748, cacheWrite: 0 },
        outputTokens: { total: 53, reasoning: 0 },
      };
      const stepUsage = {
        inputTokens: 12071,
        outputTokens: 53,
        totalTokens: 12124,
        cachedInputTokens: 11748,
        raw: rawUsage,
      };
      const messageList = new MessageList({ threadId: 'test-thread' });
      const stepPayloads: any[] = [];

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, stepUsage),
        createFinishChunk(runId, undefined, stepUsage),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onStepFinish: async payload => {
            stepPayloads.push(payload);
          },
        },
      });

      await output.consumeStream();

      expect(stepPayloads).toHaveLength(1);
      expect(stepPayloads[0].usage.raw).toEqual(rawUsage);
      expect(stepPayloads[0].usage.cachedInputTokens).toBe(11748);
    });

    it('should expose raw usage in onFinish usage and totalUsage', async () => {
      const runId = 'test-run';
      const rawUsage = {
        inputTokens: { total: 12071, noCache: 323, cacheRead: 11748, cacheWrite: 0 },
        outputTokens: { total: 53, reasoning: 0 },
      };
      const stepUsage = {
        inputTokens: 12071,
        outputTokens: 53,
        totalTokens: 12124,
        cachedInputTokens: 11748,
        raw: rawUsage,
      };
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, stepUsage),
        createFinishChunk(runId, undefined, stepUsage),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.usage?.raw).toEqual(rawUsage);
      expect(finishPayload?.totalUsage?.raw).toEqual(rawUsage);
      expect((await output.usage)?.raw).toEqual(rawUsage);
      expect((await output.totalUsage)?.raw).toEqual(rawUsage);
    });

    it('preserves step detail and raw usage when finish usage is the authoritative total', async () => {
      const runId = 'test-run';
      const rawUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createStepFinishChunk(runId, undefined, {
            inputTokens: 1,
            outputTokens: 1,
            totalTokens: 2,
            reasoningTokens: 3,
            cachedInputTokens: 4,
            raw: rawUsage,
          }),
          createFinishChunk(runId, undefined, {
            inputTokens: 2,
            outputTokens: 2,
            totalTokens: 4,
            reasoningTokens: 10,
            cachedInputTokens: 20,
          }),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        finishUsageIsTotal: true,
        options: { runId },
      });

      await output.consumeStream();

      const usage = await output.usage;
      expect(usage).toEqual({
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 4,
        reasoningTokens: 10,
        cachedInputTokens: 20,
        raw: rawUsage,
      });
      expect(Object.keys(usage).sort()).toEqual(
        ['cachedInputTokens', 'inputTokens', 'outputTokens', 'raw', 'reasoningTokens', 'totalTokens'].sort(),
      );
    });

    it('should call onFinish with the suspended payload shape when the stream suspends', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        {
          type: 'text-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { text: 'partial answer' },
        },
        {
          type: 'tool-call',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
            toolName: 'findUserTool',
            args: { name: 'Dero Israel' },
            providerExecuted: false,
          },
        },
        {
          type: 'tool-call-approval',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
            toolName: 'findUserTool',
            args: { name: 'Dero Israel' },
            resumeSchema: '{}',
          },
        },
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      // Core fields the AGENT_RUN span end reads.
      expect(finishPayload).toMatchObject({
        finishReason: 'suspended',
        suspendReason: 'tool-call-approval',
        toolName: 'findUserTool',
        toolCallId: 'call-1',
      });
      // Empty defaults keep the suspended callback payload contract-complete.
      expect(finishPayload.text).toBe('');
      expect(finishPayload.toolCalls).toEqual([]);
      expect(finishPayload.toolResults).toEqual([]);
      expect(finishPayload.steps).toEqual([]);
      expect(finishPayload.usage).toEqual({ inputTokens: undefined, outputTokens: undefined, totalTokens: undefined });
      expect(finishPayload.totalUsage).toEqual({
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      });
      expect(finishPayload.response).toEqual({});
      expect(finishPayload.content).toEqual([]);
    });

    it('should call onFinish with the aborted payload shape when the stream is aborted', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        {
          type: 'text-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { text: 'partial answer' },
        },
        {
          type: 'abort',
          runId,
          from: ChunkFrom.AGENT,
          payload: {},
        },
        {
          type: 'text-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { text: ' post-abort provider output' },
        },
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      // Core field the AGENT_RUN span end reads.
      expect(finishPayload).toMatchObject({
        finishReason: 'aborted',
      });
      // The abort payload snapshots only text buffered before the terminal abort chunk.
      expect(finishPayload.text).toBe('partial answer');
      expect(finishPayload.text).not.toContain('post-abort provider output');
      expect(finishPayload.toolCalls).toEqual([]);
      expect(finishPayload.toolResults).toEqual([]);
      expect(finishPayload.steps).toEqual([]);
      expect(finishPayload.usage).toEqual({ inputTokens: undefined, outputTokens: undefined, totalTokens: undefined });
      expect(finishPayload.totalUsage).toEqual({
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      });
      expect(finishPayload.response).toEqual({});
      expect(finishPayload.content).toEqual([]);
    });

    it('should report usage from steps completed before the abort in the aborted onFinish payload', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId),
        {
          type: 'text-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { text: 'partial answer' },
        },
        {
          type: 'abort',
          runId,
          from: ChunkFrom.AGENT,
          payload: {},
        },
        createStepFinishChunk(runId, undefined, { inputTokens: 99, outputTokens: 99, totalTokens: 198 }),
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload.finishReason).toBe('aborted');
      expect(finishPayload.usage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
      expect(finishPayload.totalUsage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    });

    it('should sum usage across all steps completed before the abort and report the last step as usage', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, {
          inputTokens: 10,
          outputTokens: 20,
          totalTokens: 30,
          reasoningTokens: 3,
          cachedInputTokens: 4,
        }),
        createStepFinishChunk(runId, undefined, {
          inputTokens: 5,
          outputTokens: 5,
          totalTokens: 10,
          reasoningTokens: 2,
        }),
        {
          type: 'abort',
          runId,
          from: ChunkFrom.AGENT,
          payload: {},
        },
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload.finishReason).toBe('aborted');
      expect(finishPayload.totalUsage).toMatchObject({
        inputTokens: 15,
        outputTokens: 25,
        totalTokens: 40,
        reasoningTokens: 5,
        cachedInputTokens: 4,
      });
      expect(finishPayload.usage).toMatchObject({
        inputTokens: 5,
        outputTokens: 5,
        totalTokens: 10,
        reasoningTokens: 2,
      });
    });

    it('should keep completed-step usage in the aborted payload after a continuing goal truncates the step buffer', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, { inputTokens: 10, outputTokens: 20, totalTokens: 30 }),
        createGoalChunk(runId, { shouldContinue: true }),
        { type: 'text-delta', runId, from: ChunkFrom.AGENT, payload: { id: 'text-1', text: 'next turn' } },
        {
          type: 'abort',
          runId,
          from: ChunkFrom.AGENT,
          payload: {},
        },
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload.finishReason).toBe('aborted');
      expect(finishPayload.totalUsage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
      expect(finishPayload.usage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    });

    it('should keep completed-step usage in the aborted payload after restoring serialized state', async () => {
      const runId = 'test-run';
      let finishPayload: any;

      const first = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createStepFinishChunk(runId, undefined, { inputTokens: 10, outputTokens: 20, totalTokens: 30 }),
          createGoalChunk(runId, { shouldContinue: true }),
        ] as ChunkType[]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      await first.consumeStream();

      const restored = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream: createChunkStream([{ type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} }] as ChunkType[]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
        initialState: JSON.parse(JSON.stringify(first.serializeState())),
      });
      await restored.consumeStream();

      expect(finishPayload.finishReason).toBe('aborted');
      expect(finishPayload.totalUsage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
      expect(finishPayload.usage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
    });

    it('reports finishReason "aborted" and no tripwire when a caller abort bails through the tripwire path', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      // A caller `abortSignal` cancellation enqueues an `abort` chunk and then bails through the
      // shared execution-bail path, which emits a `finish` chunk with `reason: 'tripwire'` and no
      // real step tripwire. The result must be reported as a cancellation, not a processor block.
      const stream = createChunkStream([
        {
          type: 'text-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: { text: 'partial answer' },
        },
        {
          type: 'abort',
          runId,
          from: ChunkFrom.AGENT,
          payload: {},
        },
        {
          type: 'finish',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            id: 'finish-1',
            output: {
              steps: [],
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            },
            stepResult: {
              reason: 'tripwire',
              warnings: [],
              isContinued: false,
            },
            metadata: {},
            messages: { nonUser: [], all: [] },
          },
        },
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      expect(await output.finishReason).toBe('aborted');
      expect(output.tripwire).toBeUndefined();
    });

    it('still surfaces a real processor tripwire on the finish chunk (no abort)', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });

      // A genuine processor tripwire bails with `reason: 'tripwire'` and carries real tripwire data
      // on the last step. Without a preceding abort, the tripwire must still be surfaced.
      const stream = createChunkStream([
        {
          type: 'finish',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            id: 'finish-1',
            output: {
              steps: [
                {
                  tripwire: {
                    reason: 'Blocked by moderation processor',
                    processorId: 'moderation',
                  },
                },
              ],
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            },
            stepResult: {
              reason: 'tripwire',
              warnings: [],
              isContinued: false,
            },
            metadata: {},
            messages: { nonUser: [], all: [] },
          },
        },
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: '__GATEWAY_OPENAI_MODEL__', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      expect(output.tripwire).toEqual({
        reason: 'Blocked by moderation processor',
        processorId: 'moderation',
        retry: undefined,
        metadata: undefined,
      });
    });

    it('should keep the latest step raw usage across multiple steps', async () => {
      const runId = 'test-run';
      const firstRaw = {
        inputTokens: { total: 100, cacheRead: 0, cacheWrite: 100 },
        outputTokens: { total: 20 },
      };
      const secondRaw = {
        inputTokens: { total: 150, cacheRead: 100, cacheWrite: 0 },
        outputTokens: { total: 30 },
      };
      const firstUsage = {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        raw: firstRaw,
      };
      const secondUsage = {
        inputTokens: 150,
        outputTokens: 30,
        totalTokens: 180,
        cachedInputTokens: 100,
        raw: secondRaw,
      };
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, firstUsage),
        createStepFinishChunk(runId, undefined, secondUsage),
        createFinishChunk(runId, undefined, secondUsage),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.totalUsage?.raw).toEqual(secondRaw);
      expect(finishPayload?.totalUsage?.inputTokens).toBe(250);
      expect(finishPayload?.totalUsage?.outputTokens).toBe(50);
    });

    it('should sum cacheCreationInputTokens across multi-step Anthropic runs', async () => {
      // Regression for PR #14674: per-step cacheWrite must be summed, not overwritten.
      const runId = 'test-run';
      const stepUsages = [
        {
          inputTokens: 4557,
          outputTokens: 113,
          totalTokens: 4670,
          cachedInputTokens: 3584,
          cacheCreationInputTokens: 967,
          cacheCreationInputTokens5m: 900,
          cacheCreationInputTokens1h: 67,
        },
        {
          inputTokens: 4848,
          outputTokens: 117,
          totalTokens: 4965,
          cachedInputTokens: 4551,
          cacheCreationInputTokens: 296,
          cacheCreationInputTokens5m: 200,
          cacheCreationInputTokens1h: 96,
        },
        {
          inputTokens: 8557,
          outputTokens: 1270,
          totalTokens: 9827,
          cachedInputTokens: 4551,
          cacheCreationInputTokens: 4005,
          cacheCreationInputTokens5m: 3000,
          cacheCreationInputTokens1h: 1005,
        },
      ];
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([
        createStepFinishChunk(runId, undefined, stepUsages[0]),
        createStepFinishChunk(runId, undefined, stepUsages[1]),
        createStepFinishChunk(runId, undefined, stepUsages[2]),
        createFinishChunk(runId, undefined, stepUsages[2]),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.totalUsage?.inputTokens).toBe(17962);
      expect(finishPayload?.totalUsage?.outputTokens).toBe(1500);
      expect(finishPayload?.totalUsage?.cachedInputTokens).toBe(12686);
      expect(finishPayload?.totalUsage?.cacheCreationInputTokens).toBe(5268);
      expect(finishPayload?.totalUsage?.cacheCreationInputTokens5m).toBe(4100);
      expect(finishPayload?.totalUsage?.cacheCreationInputTokens1h).toBe(1168);
    });

    it('should omit raw when upstream usage has no raw field', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      let finishPayload: any;

      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: {
          runId,
          onFinish: async payload => {
            finishPayload = payload;
          },
        },
      });

      await output.consumeStream();

      expect(finishPayload?.usage).toBeDefined();
      expect('raw' in finishPayload.usage).toBe(false);
      expect('raw' in finishPayload.totalUsage).toBe(false);
    });
  });

  describe('client tool observability carriers', () => {
    it('preserves observability on synthetic tool calls created from streaming input', async () => {
      const runId = 'test-run';
      const observability = {
        traceparent: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01',
      };
      const messageList = new MessageList({ threadId: 'test-thread' });
      const stream = createChunkStream([
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
            toolName: 'getWeather',
            providerExecuted: false,
            observability,
          },
        },
        {
          type: 'tool-call-delta',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
            toolName: 'getWeather',
            argsTextDelta: '{"location":"Paris"}',
          },
        },
        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
          },
        },
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();
      const result = await output.getFullOutput();

      expect(result.toolCalls[0]?.payload).toMatchObject({
        toolCallId: 'call-1',
        toolName: 'getWeather',
        args: { location: 'Paris' },
        observability,
      });
    });

    it('merges observability from the final tool-call onto an existing synthetic tool call', async () => {
      const runId = 'test-run';
      const observability = {
        traceparent: '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01',
      };
      const messageList = new MessageList({ threadId: 'test-thread' });
      const stream = createChunkStream([
        {
          type: 'tool-call-input-streaming-start',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
            toolName: 'getWeather',
            providerExecuted: false,
          },
        },
        {
          type: 'tool-call-input-streaming-end',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
          },
        },
        {
          type: 'tool-call',
          runId,
          from: ChunkFrom.AGENT,
          payload: {
            toolCallId: 'call-1',
            toolName: 'getWeather',
            args: { location: 'Paris' },
            providerExecuted: false,
            observability,
          },
        },
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ] as ChunkType[]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();
      const result = await output.getFullOutput();

      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]?.payload.observability).toEqual(observability);
    });
  });

  describe('consumeStream onError fan-out', () => {
    it('invokes every callers onError when the shared drain errors', async () => {
      const drainError = new Error('drain boom');
      const stream = new ReadableStream<ChunkType>({
        pull(controller) {
          controller.error(drainError);
        },
      });

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId: 'test-run' },
      });

      const firstErrors: unknown[] = [];
      const secondErrors: unknown[] = [];

      // First caller starts the drain; second caller shares the same drain promise.
      await Promise.all([
        output.consumeStream({ onError: e => firstErrors.push(e) }),
        output.consumeStream({ onError: e => secondErrors.push(e) }),
      ]);

      expect(firstErrors).toEqual([drainError]);
      expect(secondErrors).toEqual([drainError]);
    });

    it('does not call onError when the drain succeeds', async () => {
      const runId = 'test-run';
      const stream = createChunkStream([createStepFinishChunk(runId), createFinishChunk(runId)]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const onError = vi.fn();
      await output.consumeStream({ onError });
      await output.consumeStream({ onError });

      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('locked base stream (#25532)', () => {
    const createOutput = (runId: string) =>
      new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createTextDeltaChunk(runId, 'hello'),
          createStepFinishChunk(runId),
          createFinishChunk(runId),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

    it('routes a locked-stream failure to onError instead of rejecting', async () => {
      const output = createOutput('locked-run');
      const reader = output._getBaseStream().getReader();

      const onError = vi.fn();
      await expect(output.consumeStream({ onError })).resolves.toBeUndefined();
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(TypeError));

      reader.releaseLock();
    });

    it('does not take a second reader when getters are awaited after _getBaseStream()', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const output = createOutput('base-stream-run');
        let textPromise: Promise<string> | undefined;
        for await (const _chunk of output._getBaseStream()) {
          // The agentic loop owns the base stream reader; getters awaited
          // mid-iteration (e.g. `await self.request` on finish) must not
          // try to drain it again.
          textPromise ??= output.text;
        }
        await expect(textPromise).resolves.toBe('hello');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('consumeStream completion sharing', () => {
    it('resolves every caller only after the stream actually finishes', async () => {
      const runId = 'test-run';

      // A stream we hold open until release() is called, so we can assert that
      // no consumeStream() caller resolves before the stream is truly done.
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const stream = new ReadableStream<ChunkType>({
        async pull(controller) {
          controller.enqueue(createStepFinishChunk(runId));
          await gate;
          controller.enqueue(createFinishChunk(runId));
          controller.close();
        },
      });

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      let firstResolved = false;
      let lateResolved = false;

      // First caller starts the drain.
      const first = output.consumeStream().then(() => {
        firstResolved = true;
      });

      // Let the drain begin and buffer the first chunk while the gate is closed.
      await new Promise(resolve => setTimeout(resolve, 10));

      // A caller that arrives AFTER consumption already started must still wait
      // for the stream to finish (this is the early-return bug Fix 2 closed).
      const late = output.consumeStream().then(() => {
        lateResolved = true;
      });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(firstResolved).toBe(false);
      expect(lateResolved).toBe(false);

      release();
      await Promise.all([first, late]);

      expect(firstResolved).toBe(true);
      expect(lateResolved).toBe(true);
    });
  });

  describe('goal evaluation run-buffer truncation', () => {
    /**
     * A terminal goal-loop sequence the run buffer must handle: each judged
     * turn's step-finish is followed by a goal evaluation, and the LAST
     * evaluation is terminal (`shouldContinue: false`). The final turn's
     * chunks arrive before that terminal evaluation, never after it.
     */
    function createGoalLoopChunks(runId: string): ChunkType[] {
      return [
        // Turn 1: text + a tool call/result → continuing evaluation.
        createTextDeltaChunk(runId, 'turn one'),
        createToolCallChunk(runId, 'tc-1'),
        createToolResultChunk(runId, 'tc-1'),
        createStepFinishChunk(runId),
        createGoalChunk(runId, { shouldContinue: true }),
        // Turn 2: another tool turn → continuing evaluation.
        createTextDeltaChunk(runId, 'turn two'),
        createToolCallChunk(runId, 'tc-2'),
        createToolResultChunk(runId, 'tc-2'),
        createStepFinishChunk(runId),
        createGoalChunk(runId, { shouldContinue: true }),
        // Terminal turn: the answer, then the terminal evaluation.
        createTextDeltaChunk(runId, 'final answer'),
        createStepFinishChunk(runId),
        createGoalChunk(runId, { shouldContinue: false }),
        createFinishChunk(runId),
      ];
    }

    it('drops restored prior text at a continuing goal boundary', async () => {
      const runId = 'resumed-goal-run';
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([
          createTextDeltaChunk(runId, 'first answer'),
          createStepFinishChunk(runId),
          createGoalChunk(runId, { shouldContinue: true }),
          createTextDeltaChunk(runId, 'final answer'),
          createStepFinishChunk(runId),
          createGoalChunk(runId, { shouldContinue: false }),
          createFinishChunk(runId),
        ]),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
        resumedText: { priorText: 'before approval ', stepText: '' },
      });

      const fullOutput = await output.getFullOutput();
      expect(fullOutput.steps).toHaveLength(1);
      expect(fullOutput.text).toBe('final answer');
    });

    it('bounds buffering across continuing evaluations but preserves the terminal turn in getFullOutput()', async () => {
      const runId = 'test-run';
      const stream = createChunkStream(createGoalLoopChunks(runId));

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const fullOutput = await output.getFullOutput();

      // Run-end results cover the segment after the last CONTINUING
      // evaluation — the terminal turn survives because the terminal
      // evaluation does not truncate.
      expect(fullOutput.steps).toHaveLength(1);
      expect(fullOutput.text).toBe('final answer');
      // Earlier turns' tool data was dropped at the continuing boundaries.
      expect(fullOutput.toolCalls).toHaveLength(0);
      expect(fullOutput.toolResults).toHaveLength(0);

      // Token usage still spans the whole run (10/20/30 per step-finish, x3).
      expect(fullOutput.totalUsage).toMatchObject({ inputTokens: 30, outputTokens: 60, totalTokens: 90 });
    });

    it('clears buffered chunks on continuing evaluations so late streams replay from the last iteration boundary', async () => {
      const runId = 'test-run';
      const stream = createChunkStream(createGoalLoopChunks(runId));

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      // A stream attached after consumption replays from the last continuing
      // evaluation onward: the boundary goal chunk, the terminal turn, the
      // terminal evaluation, and the finish.
      const replayed: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        replayed.push(chunk);
      }

      expect(replayed.map(c => c.type)).toEqual(['goal', 'text-delta', 'step-finish', 'goal', 'finish']);
    });

    it('drops the judged turn arriving as a step-finish AFTER a continuing evaluation (in-process chunk order)', async () => {
      const runId = 'test-run';
      // In-process engines run the goal gate before emitting the turn's
      // step-finish (the gate decides `isContinued` first), so the judged
      // turn's step-finish lands after the continuing evaluation.
      const stream = createChunkStream([
        createTextDeltaChunk(runId, 'turn one'),
        createToolCallChunk(runId, 'tc-1'),
        createToolResultChunk(runId, 'tc-1'),
        createGoalChunk(runId, { shouldContinue: true }),
        createStepFinishChunk(runId),
        createTextDeltaChunk(runId, 'final answer'),
        createGoalChunk(runId, { shouldContinue: false }),
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const fullOutput = await output.getFullOutput();

      // The judged turn's late step-finish was dropped at the boundary; the
      // terminal turn (whose evaluation was terminal) is preserved.
      expect(fullOutput.steps).toHaveLength(1);
      expect(fullOutput.text).toBe('final answer');
      expect(fullOutput.toolCalls).toHaveLength(0);
      expect(fullOutput.toolResults).toHaveLength(0);
      expect(fullOutput.totalUsage).toMatchObject({ inputTokens: 20, outputTokens: 40, totalTokens: 60 });
    });

    it('does not truncate on a terminal evaluation without a prior continuing one', async () => {
      const runId = 'test-run';
      // A goal satisfied on the first judged turn: no continuing boundary ever
      // occurs, so the whole (single-turn) run is preserved.
      const stream = createChunkStream([
        createTextDeltaChunk(runId, 'only turn'),
        createStepFinishChunk(runId),
        createGoalChunk(runId, { shouldContinue: false }),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      const fullOutput = await output.getFullOutput();

      expect(fullOutput.text).toBe('only turn');
      expect(fullOutput.steps).toHaveLength(1);
    });

    it('does not clear buffered chunks on pending goal chunks', async () => {
      const runId = 'test-run';
      const stream = createChunkStream([
        createTextDeltaChunk(runId, 'before pending'),
        createGoalChunk(runId, { pending: true }),
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      await output.consumeStream();

      const replayed: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        replayed.push(chunk);
      }

      expect(replayed.map(c => c.type)).toEqual(['text-delta', 'goal', 'step-finish', 'finish']);
    });

    it('still delivers all chunks live to streams attached before the goal evaluation', async () => {
      const runId = 'test-run';
      const stream = createChunkStream([
        createTextDeltaChunk(runId, 'before '),
        createGoalChunk(runId, { shouldContinue: true }),
        createTextDeltaChunk(runId, 'after'),
        createStepFinishChunk(runId),
        createFinishChunk(runId),
      ]);

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });

      // Attach BEFORE consumption starts — this consumer drives the stream and
      // must see every chunk regardless of replay-buffer truncation.
      const live: ChunkType[] = [];
      for await (const chunk of output.fullStream) {
        live.push(chunk);
      }

      expect(live.map(c => c.type)).toEqual(['text-delta', 'goal', 'text-delta', 'step-finish', 'finish']);
    });
  });

  describe('multi-consumer fullStream cancellation (#19743)', () => {
    it('does not stop other fullStream subscribers when one subscriber cancels', async () => {
      let enqueue: (chunk: ChunkType) => void = () => {};
      let closeSource: () => void = () => {};
      const source = new ReadableStream<ChunkType>({
        start(controller) {
          enqueue = chunk => controller.enqueue(chunk);
          closeSource = () => controller.close();
        },
      });
      const runId = 'test-run';
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: source,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
      });
      const receivedByA: ChunkType[] = [];
      let aClosed = false;
      const consumeA = (async () => {
        for await (const chunk of output.fullStream) {
          receivedByA.push(chunk);
        }
        aClosed = true;
      })();
      // Let consumer A's start() register its listeners before anything is enqueued.
      await Promise.resolve();
      await Promise.resolve();
      // Consumer B attaches, reads one chunk, then cancels — simulating a client
      // disconnect on a second concurrent stream of the same output.
      const readerB = output.fullStream.getReader();
      enqueue(createTextDeltaChunk(runId, 'before '));
      await readerB.read();
      await readerB.cancel();
      // More chunks arrive after B has cancelled — A must still receive them.
      enqueue(createTextDeltaChunk(runId, 'after'));
      enqueue(createStepFinishChunk(runId));
      enqueue(createFinishChunk(runId));
      closeSource();
      await consumeA;
      expect(aClosed).toBe(true);
      expect(receivedByA.map(c => c.type)).toEqual(['text-delta', 'text-delta', 'step-finish', 'finish']);
    }, 5000);
  });

  describe('_waitUntilFinished on stream error', () => {
    it('settles a waiter that subscribed before an error chunk terminates the stream', async () => {
      const runId = 'test-run';
      const messageList = new MessageList({ threadId: 'test-thread' });
      // The source stays open after the terminal error chunk, like a provider
      // connection that died mid-stream: flush() is never reached.
      const stream = new ReadableStream<ChunkType>({
        start(controller) {
          controller.enqueue({
            type: 'error',
            runId,
            from: ChunkFrom.AGENT,
            payload: { error: new Error('provider connection error') },
          } as ChunkType);
        },
      });

      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList,
        messageId: 'msg-1',
        options: { runId },
      });

      // Subscribe BEFORE consumption starts, like #watchThreadRunCompletion does at
      // run registration. An errored stream never reaches flush(), so without the
      // error branch emitting 'finish' this promise hangs forever.
      const armedBeforeError = output._waitUntilFinished();

      void output.consumeStream({ onError: () => {} });

      const outcome = await Promise.race([
        armedBeforeError.then(() => 'settled' as const),
        new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 500)),
      ]);
      expect(outcome).toBe('settled');
      expect(output.status).toBe('failed');
    });
  });

  describe('caller-local signal exclusions', () => {
    it.each([undefined, false, true, ['system-reminder'] as const])(
      'filters after transforms without changing other consumers or aggregates (hideSignals=%j)',
      async hideSignals => {
        const runId = 'signal-exclusion-run';
        const reminder: ChunkType = { type: 'data-signal', data: { type: 'reactive', contents: 'remember this' } };
        const state: ChunkType = { type: 'data-signal', data: { type: 'state', contents: 'state' } };
        const seen: ChunkType[] = [];
        const chunks = [
          reminder,
          state,
          createTextDeltaChunk(runId, 'hello'),
          createStepFinishChunk(runId),
          createFinishChunk(runId),
        ];
        const output = new MastraModelOutput({
          model: { modelId: 'test-model', provider: 'test', version: 'v3' },
          stream: createChunkStream(chunks),
          messageList: new MessageList({ threadId: 'test-thread' }),
          messageId: 'msg-1',
          options: {
            runId,
            hideSignals: typeof hideSignals === 'boolean' ? hideSignals : hideSignals ? [...hideSignals] : undefined,
            experimentalTransform: () =>
              new TransformStream({
                transform(chunk, controller) {
                  seen.push(chunk);
                  controller.enqueue(chunk);
                },
              }),
          },
        });
        const collect = async (stream: ReadableStream<ChunkType>) => {
          const result: ChunkType[] = [];
          for await (const chunk of stream) result.push(chunk);
          return result;
        };
        const [caller, shared] = await Promise.all([
          collect(output.fullStream),
          collect(output.__getUnfilteredFullStream()),
        ]);
        expect(caller.includes(reminder)).toBe(!hideSignals);
        expect(caller.includes(state)).toBe(hideSignals !== true);
        expect(caller).toContainEqual(createTextDeltaChunk(runId, 'hello'));
        expect(caller.at(-1)?.type).toBe('finish');
        expect(shared).toContainEqual(reminder);
        expect(seen).toContainEqual(reminder);
        const control = new MastraModelOutput({
          model: { modelId: 'test-model', provider: 'test', version: 'v3' },
          stream: createChunkStream(chunks),
          messageList: new MessageList({ threadId: 'test-thread' }),
          messageId: 'msg-1',
          options: { runId },
        });
        await collect(control.fullStream);
        expect(await output.content).toEqual(await control.content);
        expect((await output.getFullOutput()).content).toEqual((await control.getFullOutput()).content);
      },
    );

    it.each(['error', 'abort'] as const)('preserves %s boundaries when every signal is excluded', async type => {
      const reminder: ChunkType = { type: 'data-signal', data: { type: 'reactive', contents: 'remember this' } };
      const terminal = {
        type,
        runId: 'terminal-run',
        from: ChunkFrom.AGENT,
        payload: { error: 'failure' },
      } as ChunkType;
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([reminder, terminal]),
        messageList: new MessageList(),
        messageId: 'msg-1',
        options: { runId: 'terminal-run', hideSignals: ['reactive', 'user', 'state', 'notification'] },
      });
      const chunks = [];
      for await (const chunk of output.fullStream) chunks.push(chunk);
      expect(chunks).toEqual([terminal]);
      await output._waitUntilFinished();
    });

    it('closes when every chunk is excluded and cancellation leaves another consumer alive', async () => {
      const reminder: ChunkType = { type: 'data-signal', data: { type: 'reactive', contents: 'remember this' } };
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream([reminder]),
        messageList: new MessageList(),
        messageId: 'msg-1',
        options: { runId: 'all-excluded', hideSignals: ['reactive'] },
      });
      const cancelled = output.fullStream;
      const caller = output.fullStream.getReader();
      const shared = output.__getUnfilteredFullStream().getReader();
      await cancelled.cancel();
      await expect(caller.read()).resolves.toEqual({ done: true, value: undefined });
      await expect(shared.read()).resolves.toEqual({ done: false, value: reminder });
      await expect(shared.read()).resolves.toEqual({ done: true, value: undefined });
    });
  });

  describe('error chunks in the per-chunk output processor pass', () => {
    const runId = 'error-bypass-run';

    function createErrorChunk(message: string): ChunkType {
      return {
        type: 'error',
        runId,
        from: ChunkFrom.AGENT,
        payload: { error: new Error(message) },
      } as ChunkType;
    }

    function createErrorFinishChunk(): ChunkType {
      return {
        type: 'finish',
        runId,
        from: ChunkFrom.AGENT,
        payload: {
          id: 'finish-err',
          output: { steps: [], usage: {} },
          stepResult: { reason: 'error', warnings: [], isContinued: false },
          metadata: {},
          messages: { nonUser: [], all: [] },
        },
      } as ChunkType;
    }

    function createToolCallsFinishChunk(): ChunkType {
      return {
        type: 'finish',
        runId,
        from: ChunkFrom.AGENT,
        payload: {
          id: 'finish-tc',
          output: { steps: [], usage: {} },
          stepResult: { reason: 'tool-calls', warnings: [], isContinued: true },
          metadata: {},
          messages: { nonUser: [], all: [] },
        },
      } as ChunkType;
    }

    function createRecordingProcessor(seen: string[]): Processor {
      return {
        id: 'part-recorder',
        name: 'Part Recorder',
        processOutputStream: async ({ part }) => {
          seen.push(part.type);
          return part;
        },
      };
    }

    async function run(chunks: ChunkType[], deferErrorChunks?: boolean) {
      const seen: string[] = [];
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: createChunkStream(chunks),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          outputProcessors: [createRecordingProcessor(seen)],
          isLLMExecutionStep: true,
          ...(deferErrorChunks !== undefined ? { deferErrorChunks } : {}),
        },
      });

      const forwarded: string[] = [];
      for await (const chunk of output.fullStream) {
        forwarded.push(chunk.type);
      }

      return { seen, forwarded };
    }

    it('should not run output processors on error chunks when deferErrorChunks is set', async () => {
      const { seen, forwarded } = await run(
        [createTextDeltaChunk(runId, 'hello'), createErrorChunk('rate limited'), createErrorFinishChunk()],
        true,
      );

      // The error is still on the stream — it is only hidden from processors.
      expect(seen).toEqual(['text-delta']);
      expect(forwarded).toContain('error');
      expect(forwarded).toContain('text-delta');
    });

    it('should still run output processors on error chunks when deferErrorChunks is not set', async () => {
      // Durable agents route only post-retry terminal errors through this path,
      // so they must keep seeing them.
      const { seen } = await run([createTextDeltaChunk(runId, 'hello'), createErrorChunk('fatal')]);

      expect(seen).toEqual(['text-delta', 'error']);
    });

    it('should keep bypassing tool-calls finish chunks regardless of deferErrorChunks', async () => {
      const { seen } = await run([createTextDeltaChunk(runId, 'hello'), createToolCallsFinishChunk()], true);

      expect(seen).toEqual(['text-delta']);
    });
  });

  describe('canceled text after state restoration (#32036)', () => {
    const runId = 'test-run';

    function createOutput(stream: ReadableStream<ChunkType>, initialState?: any) {
      return new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream,
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: {
          runId,
          outputProcessors: [{ id: 'noop', name: 'Noop', processOutputResult: async ({ messages }) => messages }],
        },
        ...(initialState ? { initialState } : {}),
      });
    }

    it('saves canceled text under the step message id announced before the state was saved', async () => {
      const original = createOutput(
        createChunkStream([
          { type: 'step-start', runId, from: ChunkFrom.AGENT, payload: { messageId: 'step-msg-1' } } as ChunkType,
          createTextDeltaChunk(runId, 'Partial reply'),
        ]),
      );
      await original.consumeStream();

      const restored = createOutput(
        createChunkStream([
          { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} } as ChunkType,
          createFinishChunk(runId),
        ]),
        JSON.parse(JSON.stringify(original.serializeState())),
      );
      await restored.consumeStream();

      const textMessages = restored.messageList.get.response
        .db()
        .filter(message => message.content.parts.some(part => part.type === 'text'));
      expect(textMessages).toHaveLength(1);
      expect(textMessages[0]!.id).toBe('step-msg-1');
      expect(textMessages[0]!.content.parts).toContainEqual(
        expect.objectContaining({ type: 'text', text: 'Partial reply' }),
      );
    });
  });
});
