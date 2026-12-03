import { ReadableStream } from 'node:stream/web';
import { asSchema } from '@internal/ai-sdk-v5';
import type { JSONSchema7 } from '@internal/ai-sdk-v5';
import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod/v4';
import { MastraError } from '../../error';
import { ConsoleLogger } from '../../logger';
import { convertArrayToReadableStream, convertAsyncIterableToArray } from '../../loop/test-utils/stream-helpers';
import type { PublicSchema } from '../../schema';
import type { ChunkType } from '../types';
import { ChunkFrom } from '../types';
import {
  StructuredOutputAccumulator,
  createJsonTextStreamTransformer,
  createObjectStreamTransformer,
  createOutputHandler,
  escapeUnescapedControlCharsInJsonStrings,
  isStructuredOutputError,
  markProducedObjectResult,
} from './output-format-handlers';
import { getChunkProducedAt, stampChunkProducedAt } from './produced-at';

function finishChunk(reason: 'stop' | 'length' | 'content-filter' | 'error'): ChunkType<unknown> {
  return {
    type: 'finish',
    runId: 'test-run',
    from: ChunkFrom.AGENT,
    payload: {
      stepResult: { reason },
      output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      metadata: {},
      messages: { all: [], user: [], nonUser: [] },
    },
  };
}

describe('escapeUnescapedControlCharsInJsonStrings', () => {
  it('should escape newlines inside JSON strings', () => {
    const input = '{"message": "Hello\nWorld"}';
    const expected = '{"message": "Hello\\nWorld"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should escape carriage returns inside JSON strings', () => {
    const input = '{"message": "Hello\rWorld"}';
    const expected = '{"message": "Hello\\rWorld"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should escape tabs inside JSON strings', () => {
    const input = '{"message": "Hello\tWorld"}';
    const expected = '{"message": "Hello\\tWorld"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should not escape newlines outside JSON strings', () => {
    const input = '{\n  "message": "Hello"\n}';
    const expected = '{\n  "message": "Hello"\n}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should preserve already-escaped sequences', () => {
    const input = '{"message": "Hello\\nWorld"}';
    const expected = '{"message": "Hello\\nWorld"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle escaped quotes inside strings', () => {
    const input = '{"message": "He said \\"Hello\nWorld\\""}';
    const expected = '{"message": "He said \\"Hello\\nWorld\\""}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle multiple strings with mixed newlines', () => {
    const input = '{"a": "line1\nline2", "b": "line3\nline4"}';
    const expected = '{"a": "line1\\nline2", "b": "line3\\nline4"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle complex nested JSON with newlines in strings', () => {
    const input = `{"outer": {"inner": "value with
newline"}, "array": ["item1
continued", "item2"]}`;
    const expected = '{"outer": {"inner": "value with\\nnewline"}, "array": ["item1\\ncontinued", "item2"]}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle empty strings', () => {
    const input = '{"message": ""}';
    const expected = '{"message": ""}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle string with only newline', () => {
    const input = '{"message": "\n"}';
    const expected = '{"message": "\\n"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle CRLF sequences', () => {
    const input = '{"message": "Hello\r\nWorld"}';
    const expected = '{"message": "Hello\\r\\nWorld"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle partial/incomplete JSON (streaming scenario)', () => {
    // During streaming, we might have incomplete JSON
    const input = '{"message": "Hello\nWor';
    const expected = '{"message": "Hello\\nWor';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });

  it('should handle backslash at end of string', () => {
    const input = '{"path": "C:\\\\"}';
    const expected = '{"path": "C:\\\\"}';
    expect(escapeUnescapedControlCharsInJsonStrings(input)).toBe(expected);
  });
});

describe('output-format-handlers', () => {
  describe('truncated structured output', () => {
    const schema = z.object({ name: z.string(), items: z.array(z.string()), total: z.number().optional() });

    async function transform(
      text: string,
      options: Parameters<typeof createObjectStreamTransformer<z.infer<typeof schema>>>[0] = {
        structuredOutput: { schema },
      },
      endChunks: ChunkType<z.infer<typeof schema>>[] = [finishChunk('length') as ChunkType<z.infer<typeof schema>>],
    ) {
      const chunks = await convertAsyncIterableToArray(
        convertArrayToReadableStream<ChunkType<z.infer<typeof schema>>>([
          {
            type: 'text-delta',
            runId: 'test-run',
            from: ChunkFrom.AGENT,
            payload: { id: 'text-1', text },
          },
          {
            type: 'text-end',
            runId: 'test-run',
            from: ChunkFrom.AGENT,
            payload: { id: 'text-1' },
          },
          ...endChunks,
        ]).pipeThrough(createObjectStreamTransformer(options)),
      );
      return chunks;
    }

    it.each(['strict', 'warn', 'fallback'] as const)(
      'does not publish an answer for an error finish with the %s strategy',
      async errorStrategy => {
        for (const text of ['{"name":"Ana","items":[]}', 'not JSON']) {
          const finish = finishChunk('error') as ChunkType<z.infer<typeof schema>>;
          const chunks = await transform(
            text,
            { structuredOutput: { schema, errorStrategy, fallbackValue: { name: 'fallback', items: [] } } },
            [finish],
          );

          expect(chunks.filter(chunk => chunk.type === 'object-result')).toEqual([]);
          expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
          expect(chunks.at(-1)).toEqual(finish);
        }
      },
    );

    it.each(['length', 'content-filter'] as const)('rejects schema-valid JSON repaired after %s', async reason => {
      const chunks = await transform('{"name":"Ana","items":["lettuce","carrot"', { structuredOutput: { schema } }, [
        finishChunk(reason) as ChunkType<z.infer<typeof schema>>,
      ]);

      expect(chunks.filter(chunk => chunk.type === 'object-result')).toEqual([]);
      const errors = chunks.filter(chunk => chunk.type === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.payload.error).toMatchObject({
        id: 'STRUCTURED_OUTPUT_TRUNCATED',
        details: { finishReason: reason },
      });
    });

    it('reports truncation before schema validation for a missing required field', async () => {
      const requiredSchema = schema.extend({ total: z.number() });
      const chunks = await transform('{"name":"Ana","items":["lettuce"]', {
        structuredOutput: { schema: requiredSchema },
      });

      expect(chunks.find(chunk => chunk.type === 'error')?.payload.error).toMatchObject({
        id: 'STRUCTURED_OUTPUT_TRUNCATED',
      });
    });

    it('routes truncation through warn without emitting a final result', async () => {
      const logger = new ConsoleLogger({ level: 'debug' });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const chunks = await transform('{"name":"Ana","items":[]', {
        structuredOutput: { schema, errorStrategy: 'warn' },
        logger,
      });

      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('finished with reason "length"'));
      expect(chunks.filter(chunk => chunk.type === 'error' || chunk.type === 'object-result')).toEqual([]);
    });

    it('routes truncation through fallback exactly once', async () => {
      const fallbackValue = { name: 'Fallback', items: [] };
      const chunks = await transform('{"name":"Ana","items":[]', {
        structuredOutput: { schema, errorStrategy: 'fallback', fallbackValue },
      });

      expect(chunks.filter(chunk => chunk.type === 'object-result')).toEqual([
        {
          type: 'object-result',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          object: fallbackValue,
          metadata: { fallback: true },
        },
      ]);
      expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
    });

    it('finalizes normal stop output once before the finish chunk', async () => {
      const chunks = await transform('{"name":"Ana","items":[]}', { structuredOutput: { schema } }, [
        finishChunk('stop') as ChunkType<z.infer<typeof schema>>,
      ]);

      expect(chunks.filter(chunk => chunk.type === 'object-result')).toHaveLength(1);
      expect(chunks.map(chunk => chunk.type)).toEqual(['object', 'text-delta', 'text-end', 'object-result', 'finish']);
    });

    it('finalizes on finish without text-end', async () => {
      const chunks = await convertAsyncIterableToArray(
        convertArrayToReadableStream<ChunkType<z.infer<typeof schema>>>([
          {
            type: 'text-delta',
            runId: 'test-run',
            from: ChunkFrom.AGENT,
            payload: { id: 'text-1', text: '{"name":"Ana","items":[]}' },
          },
          finishChunk('stop') as ChunkType<z.infer<typeof schema>>,
        ]).pipeThrough(createObjectStreamTransformer({ structuredOutput: { schema } })),
      );

      expect(chunks.filter(chunk => chunk.type === 'object-result')).toHaveLength(1);
    });

    it('preserves flush finalization when finish is omitted', async () => {
      const chunks = await transform('{"name":"Ana","items":[]}', { structuredOutput: { schema } }, []);

      expect(chunks.filter(chunk => chunk.type === 'object-result')).toHaveLength(1);
    });
  });

  describe('multi-step runs (#25038)', () => {
    const schema = z.object({ answer: z.string() });
    type Out = z.infer<typeof schema>;

    const stepStart = (): ChunkType<Out> =>
      ({ type: 'step-start', runId: 'test-run', from: ChunkFrom.AGENT, payload: {} }) as unknown as ChunkType<Out>;
    const textDelta = (text: string): ChunkType<Out> => ({
      type: 'text-delta',
      runId: 'test-run',
      from: ChunkFrom.AGENT,
      payload: { id: 'text-1', text },
    });
    const finish = (reason: 'stop' | 'tool-calls' | 'length' | 'content-filter' | 'error'): ChunkType<Out> =>
      ({
        ...finishChunk('stop'),
        payload: { ...finishChunk('stop').payload, stepResult: { reason } },
      }) as ChunkType<Out>;

    const toolCall = (providerExecuted?: boolean): ChunkType<Out> =>
      ({
        type: 'tool-call',
        runId: 'test-run',
        from: ChunkFrom.AGENT,
        payload: { toolCallId: 'call-1', toolName: 'lookup', args: {}, providerExecuted },
      }) as unknown as ChunkType<Out>;

    async function run(chunks: ChunkType<Out>[]) {
      return convertAsyncIterableToArray(
        convertArrayToReadableStream(chunks).pipeThrough(
          createObjectStreamTransformer({ structuredOutput: { schema } }),
        ),
      );
    }

    it('does not validate text from a step that calls tools', async () => {
      const chunks = await run([textDelta('Let me look that up.'), toolCall(), finish('tool-calls')]);

      expect(chunks.filter(chunk => chunk.type === 'error' || chunk.type === 'object-result')).toEqual([]);
    });

    it('finalizes a tool-calls finish that carries no client tool calls', async () => {
      const noTools = await run([textDelta('{"answer":"bedrock"}'), finish('tool-calls')]);
      const providerTool = await run([textDelta('{"answer":"search"}'), toolCall(true), finish('stop')]);

      expect(noTools.filter(chunk => chunk.type === 'object-result').map(chunk => chunk.object)).toEqual([
        { answer: 'bedrock' },
      ]);
      expect(providerTool.filter(chunk => chunk.type === 'object-result').map(chunk => chunk.object)).toEqual([
        { answer: 'search' },
      ]);
    });

    it.each(['Let me look that up.', '{"answer":"draft"}'])(
      'finalizes only the terminal step after %s',
      async intermediate => {
        const chunks = await run([
          stepStart(),
          textDelta(intermediate),
          toolCall(),
          finish('tool-calls'),
          stepStart(),
          textDelta('{"answer":"final"}'),
          finish('stop'),
        ]);

        expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
        expect(chunks.filter(chunk => chunk.type === 'object-result').map(chunk => chunk.object)).toEqual([
          { answer: 'final' },
        ]);
      },
    );

    it('still reports an invalid terminal answer', async () => {
      const chunks = await run([
        stepStart(),
        textDelta('{"answer":"draft"}'),
        toolCall(),
        finish('tool-calls'),
        stepStart(),
        textDelta('not json'),
        finish('stop'),
      ]);

      expect(chunks.filter(chunk => chunk.type === 'object-result')).toEqual([]);
      expect(chunks.filter(chunk => chunk.type === 'error')).toHaveLength(1);
    });

    it('does not turn narration from an errored tool-calling step into a result', async () => {
      const chunks = await run([textDelta('{"answer":"draft"}'), toolCall(), finish('error')]);

      expect(chunks.filter(chunk => chunk.type === 'error' || chunk.type === 'object-result')).toEqual([]);
    });

    it.each(['length', 'content-filter'] as const)(
      'reports truncation on %s even with pending tool calls',
      async reason => {
        const chunks = await run([textDelta('{"answer":"dra'), toolCall(), finish(reason)]);

        expect(chunks.filter(chunk => chunk.type === 'object-result')).toEqual([]);
        const errors = chunks.filter(chunk => chunk.type === 'error');
        expect(errors).toHaveLength(1);
        expect(errors[0]?.payload.error).toMatchObject({
          id: 'STRUCTURED_OUTPUT_TRUNCATED',
          details: { finishReason: reason },
        });
      },
    );
  });

  describe.each([true, false])('recovery with text-end: %s', includeTextEnd => {
    it.each(['warn', 'fallback'] as const)(
      'handles %s validation once through the configured logger',
      async errorStrategy => {
        const schema = z.object({ name: z.string() });
        const fallbackValue = { name: 'Default' };
        const logger = new ConsoleLogger({ level: 'debug' });
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
        const transformer = createObjectStreamTransformer({
          structuredOutput: { schema, errorStrategy, fallbackValue },
          logger,
        });
        const stream = new ReadableStream<ChunkType<z.infer<typeof schema>>>({
          start(controller) {
            controller.enqueue({
              type: 'text-delta',
              runId: 'recovery-run',
              from: ChunkFrom.AGENT,
              payload: { id: 'text-1', text: '[1,2,3]' },
            });
            if (includeTextEnd) {
              controller.enqueue({
                type: 'text-end',
                runId: 'recovery-run',
                from: ChunkFrom.AGENT,
                payload: { id: 'text-1' },
              });
            }
            controller.close();
          },
        }).pipeThrough(transformer);
        const chunks: ChunkType<z.infer<typeof schema>>[] = [];
        for await (const chunk of stream) chunks.push(chunk);

        expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
        expect(error).not.toHaveBeenCalled();
        const results = chunks.filter(chunk => chunk.type === 'object-result');
        if (errorStrategy === 'warn') {
          expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Structured output validation failed'));
          expect(results).toEqual([]);
        } else {
          expect(warn).not.toHaveBeenCalled();
          expect(results).toEqual([
            {
              type: 'object-result',
              runId: 'recovery-run',
              from: ChunkFrom.AGENT,
              object: fallbackValue,
              metadata: { fallback: true },
            },
          ]);
        }
      },
    );
  });

  describe('schema validation', () => {
    it('should preserve raw non-JSON text in validation error details', async () => {
      const schema = z.object({ name: z.string() });
      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });
      const rawText = 'Lo siento, no puedo ayudarte con eso.';
      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: rawText },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);
      const error = chunks.find(chunk => chunk?.type === 'error')?.payload?.error;

      expect(error).toBeInstanceOf(MastraError);
      expect((error as MastraError).id).toBe('STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED');
      expect((error as MastraError).details).toEqual({ value: rawText });
    });

    it('should validate against zod schema and provide detailed error messages', async () => {
      const schema = z.object({
        name: z.string().min(3),
        age: z.number().positive(),
        email: z.string().email(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"nam' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: 'e":"Jo",' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '"age":-5,' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '"email":"invalid"}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
      ];
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      // Should have error chunk with validation details
      const errorChunk = chunks.find(c => c?.type === 'error');

      expect(errorChunk).toBeDefined();

      expect(errorChunk?.payload?.error).toBeInstanceOf(Error);
      expect((errorChunk?.payload?.error as Error).message).toContain('Structured output validation failed');
      expect((errorChunk?.payload?.error as Error).message).toContain(
        'Too small: expected string to have >=3 characters',
      );
      expect((errorChunk?.payload?.error as Error).message).toContain('name:');
      expect((errorChunk?.payload?.error as Error).message).toContain('Too small: expected number to be >0');
      expect((errorChunk?.payload?.error as Error).message).toContain('age:');
      expect((errorChunk?.payload?.error as Error).message).toContain('Invalid email address');
      expect((errorChunk?.payload?.error as Error).message).toContain('email:');
      expect((errorChunk?.payload?.error as Error).cause).toBeInstanceOf(z.ZodError);
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues).toHaveLength(3);
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues[0].message).toContain(
        'Too small: expected string to have >=3 characters',
      );
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues[0].path).toEqual(['name']);
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues[1].message).toContain(
        'Too small: expected number to be >0',
      );
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues[1].path).toEqual(['age']);
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues[2].message).toContain(
        'Invalid email address',
      );
      expect(((errorChunk?.payload?.error as Error).cause as z.ZodError).issues[2].path).toEqual(['email']);
    });

    it('should successfully validate correct zod schema', async () => {
      const schema = z.object({
        name: z.string(),
        age: z.number(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"John","age":30}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ name: 'John', age: 30 });
    });

    it('should extract final JSON object from mixed prompt-injection text', async () => {
      const schema = z.object({
        decision: z.enum(['done', 'continue', 'waiting']),
        reason: z.string(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema, jsonPromptInjection: true },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: 'I will inspect the files first.\n' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"decision":"done","reason":"verified with tools"}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ decision: 'done', reason: 'verified with tools' });
    });

    it('should validate on text-end chunk', async () => {
      const schema = z.object({
        name: z.string(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"John"}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      // Verify text-end is emitted first
      const textEndChunk = chunks.find(c => c?.type === 'text-end');
      expect(textEndChunk).toBeDefined();

      // Verify object-result is emitted after text-end
      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ name: 'John' });

      // Verify ordering: text-end comes before object-result
      const textEndIndex = chunks.findIndex(c => c?.type === 'text-end');
      const objectResultIndex = chunks.findIndex(c => c?.type === 'object-result');
      expect(textEndIndex).toBeLessThan(objectResultIndex);
    });

    it('should use zod transform and default values', async () => {
      const schema = z.object({
        name: z.string().transform(s => s.toUpperCase()),
        age: z.number().default(18),
        status: z.string().default('active'),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"john"}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      // Transform should uppercase the name, defaults should be applied
      expect(objectResultChunk?.object).toEqual({ name: 'JOHN', age: 18, status: 'active' });
    });

    it('should validate zod array schema', async () => {
      const schema = z.array(
        z.object({
          id: z.number(),
          name: z.string(),
        }),
      );

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      // Arrays are wrapped in {elements: [...]} by the LLM
      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"elements":[{"id":1,"name":"Alice"},{"id":2,"name":"Bob"}]}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual([
        { id: 1, name: 'Alice' },
        { id: 2, name: 'Bob' },
      ]);
    });

    describe('arrays of primitives (#23980)', () => {
      const finishChunk: ChunkType<any> = {
        type: 'finish',
        runId: 'test-run',
        from: ChunkFrom.AGENT,
        payload: {
          stepResult: { reason: 'stop' },
          output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
          metadata: {},
          messages: { all: [], user: [], nonUser: [] },
        },
      };

      const textDelta = (text: string): ChunkType<any> => ({
        type: 'text-delta',
        runId: 'test-run',
        from: ChunkFrom.AGENT,
        payload: { id: 'text-1', text },
      });

      async function run(schema: any, deltas: string[]) {
        const transformer = createObjectStreamTransformer({ structuredOutput: { schema } });
        // @ts-expect-error - web/stream readable stream type error
        const stream = convertArrayToReadableStream([...deltas.map(textDelta), finishChunk]).pipeThrough(transformer);
        const chunks = await convertAsyncIterableToArray(stream);
        return {
          objects: chunks.filter(c => c?.type === 'object').map(c => (c as any).object),
          result: chunks.find(c => c?.type === 'object-result'),
        };
      }

      it.each([
        ['strings', z.array(z.string()), '{"elements":["alpha","beta"]}', ['alpha', 'beta']],
        ['numbers', z.array(z.number()), '{"elements":[1,2,3]}', [1, 2, 3]],
        ['booleans', z.array(z.boolean()), '{"elements":[true,false]}', [true, false]],
        ['nullable strings', z.array(z.string().nullable()), '{"elements":["a",null,"b"]}', ['a', null, 'b']],
      ])('resolves %s from a single delta', async (_label, schema, text, expected) => {
        const { result } = await run(schema, [text]);
        expect(result?.type).toBe('object-result');
        expect((result as any).object).toEqual(expected);
      });

      it('withholds a partially streamed primitive until it is complete', async () => {
        const { objects, result } = await run(z.array(z.string()), [
          '{"elements":["al',
          'pha","be',
          'ta",',
          '"gamma"]}',
        ]);

        // Never emits a truncated string
        for (const partial of objects) {
          for (const el of partial as string[]) {
            expect(['alpha', 'beta', 'gamma']).toContain(el);
          }
        }
        expect(objects.at(-1)).toEqual(['alpha', 'beta', 'gamma']);
        expect((result as any).object).toEqual(['alpha', 'beta', 'gamma']);
      });

      it('withholds a partially streamed number until it is complete', async () => {
        const { objects, result } = await run(z.array(z.number()), ['{"elements":[1', '23,4', '5]}']);

        expect(objects).not.toContainEqual([1]);
        expect(objects).not.toContainEqual([123, 4]);
        expect((result as any).object).toEqual([123, 45]);
      });

      it('rejects primitives that fail the item schema', async () => {
        const transformer = createObjectStreamTransformer({ structuredOutput: { schema: z.array(z.number()) } });
        // @ts-expect-error - web/stream readable stream type error
        const stream = convertArrayToReadableStream([textDelta('{"elements":[1,"two"]}'), finishChunk]).pipeThrough(
          transformer,
        );
        const chunks = await convertAsyncIterableToArray(stream);

        expect(chunks.find(c => c?.type === 'object-result')).toBeUndefined();
        const errorChunk = chunks.find(c => c?.type === 'error');
        expect(errorChunk).toBeDefined();
        expect((errorChunk as any).payload.error.message).toContain('Structured output validation failed');
      });
    });

    it('should validate zod enum schema', async () => {
      const schema = z.enum(['red', 'green', 'blue']);

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      // Enums are wrapped in {result: ""} by the LLM
      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"result":"green"}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toBe('green');
    });

    it('should validate invalid zod enum and provide error', async () => {
      const schema = z.enum(['red', 'green', 'blue']);

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"result":"yellow"}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeDefined();
      expect((errorChunk?.payload?.error as Error)?.message).toContain('Structured output validation failed');
    });
  });

  describe('zod v4 compatibility', () => {
    it('should validate zod v4 schema with detailed errors', async () => {
      const schema = z.object({
        email: z.string().email(),
        score: z.number().min(0).max(100),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"Jo","age":-5}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeDefined();
      expect((errorChunk?.payload?.error as Error).message).toContain('Structured output validation failed');
    });

    it('should successfully validate zod v4 schema', async () => {
      const schema = z.object({
        username: z.string(),
        active: z.boolean(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"username":"bob","active":true}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ username: 'bob', active: true });
    });
  });

  describe('ai sdk schema compatibility', () => {
    it('should handle AI SDK Schema (already wrapped) correctly', async () => {
      // Create an AI SDK Schema from a Zod schema
      const zodSchema = z.object({
        id: z.string(),
        value: z.number(),
      });
      const aiSdkSchema = asSchema(zodSchema) as PublicSchema<z.infer<typeof zodSchema>>;

      const transformer = createObjectStreamTransformer<z.infer<typeof zodSchema>>({
        structuredOutput: { schema: aiSdkSchema },
      });

      const streamParts: any[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"id":"abc","value":42}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ id: 'abc', value: 42 });
    });
  });

  describe('json schema compatibility', () => {
    it('should validate json schema successfully', async () => {
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          title: { type: 'string' },
          price: { type: 'number' },
        },
        required: ['title', 'price'],
      };

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: any[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"title":"Product","price":29.99}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ title: 'Product', price: 29.99 });
    });

    it('should pass through json schema without strict validation', async () => {
      // JSON Schema doesn't have the same validation capabilities as Zod
      // So we mainly ensure it doesn't error and passes through the data
      const schema: JSONSchema7 = {
        type: 'object',
        properties: {
          id: { type: 'number' },
        },
      };

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: any[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"id":123}' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ id: 123 });
    });
  });

  describe('token extraction (preprocessText)', () => {
    it('should extract JSON from LMStudio <|message|> token wrapper', async () => {
      const schema = z.object({
        primitiveId: z.string(),
        primitiveType: z.string(),
        prompt: z.string(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            id: '1',
            text: '<|channel|>final <|constrain|>JSON<|message|>{"primitiveId":"weatherAgent","primitiveType":"agent","prompt":"What is the weather?"}',
          },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({
        primitiveId: 'weatherAgent',
        primitiveType: 'agent',
        prompt: 'What is the weather?',
      });
    });

    it('should extract JSON from multiline content in <|message|> wrapper', async () => {
      const schema = z.object({
        name: z.string(),
        value: z.number(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            id: '1',
            text: '<|channel|>final <|message|>{\n  "name": "test",\n  "value": 42\n}',
          },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ name: 'test', value: 42 });
    });

    it('should handle JSON wrapped in ```json code blocks', async () => {
      const schema = z.object({
        title: z.string(),
        count: z.number(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            id: '1',
            text: '```json\n{"title":"Test","count":5}\n```',
          },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ title: 'Test', count: 5 });
    });

    it('should preserve ```json fences inside valid JSON string values', async () => {
      const schema = z.object({
        response: z.string(),
        status: z.string(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const response = 'API example:\n```json\nPOST /v1/payments\n{\n  "customerId": "cust_123"\n}\n```';

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            id: '1',
            text: JSON.stringify({ response, status: 'ok' }),
          },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({ response, status: 'ok' });
    });
  });

  describe('unescaped newlines in JSON strings', () => {
    it('should handle LLM output with actual newlines in string values instead of \\n escape sequences', async () => {
      // This test reproduces the issue where LLMs output actual newlines in JSON strings
      // instead of properly escaped \n sequences, breaking JSON parsing
      //
      // User report: "Line breaks aren't being properly escaped: instead of getting \n
      // in my strings, I'm getting actual newline characters that completely break
      // the JSON object structure."
      const schema = z.object({
        fieldId: z.string(),
        content: z.string(),
        summary: z.string(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      // Simulates LLM outputting actual newlines instead of \n escape sequences
      // This is invalid JSON but commonly produced by LLMs
      const invalidJsonWithActualNewlines = `{"fieldId": "interview_notes", "content": "The candidate discussed:
- Point 1
- Point 2
- Point 3", "summary": "Good candidate
with strong skills"}`;

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: invalidJsonWithActualNewlines },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      // The system should handle this gracefully and parse the content
      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({
        fieldId: 'interview_notes',
        content: `The candidate discussed:
- Point 1
- Point 2
- Point 3`,
        summary: `Good candidate
with strong skills`,
      });

      // Should NOT have an error chunk
      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeUndefined();
    });

    it('should handle streaming chunks with unescaped newlines spread across deltas', async () => {
      // More realistic scenario: newlines appear across multiple streaming chunks
      const schema = z.object({
        notes: z.string(),
        recommendation: z.string(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"notes": "First line' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          // Actual newline in the middle of a string value
          payload: { id: 'text-1', text: '\nSecond line' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '\nThird line", "recommendation": "Proceed' },
        },
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '\nwith interview"}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual({
        notes: 'First line\nSecond line\nThird line',
        recommendation: 'Proceed\nwith interview',
      });

      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeUndefined();
    });

    it('should handle interview transcript extraction with paragraph fields containing newlines', async () => {
      // Reproduces the exact user scenario: interview transcription with paragraph fields
      const noteFillerOutputSchema = z.object({
        field_experience: z.string().describe('Previous work experience'),
        field_skills: z.string().describe('Technical skills'),
        field_motivation: z.string().describe('Motivation for the role'),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema: noteFillerOutputSchema },
      });

      // This is what the LLM might output - actual newlines instead of \n
      const llmOutput = `{"field_experience": "Worked at Company A for 3 years
Key responsibilities:
- Led team of 5 engineers
- Delivered 3 major projects", "field_skills": "Languages:
- Python
- JavaScript
- Go

Frameworks:
- React
- Django", "field_motivation": "Looking for growth opportunities
Want to work on challenging problems"}`;

      const streamParts: ChunkType<typeof noteFillerOutputSchema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: llmOutput },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();

      // The content should be preserved with the newlines
      expect(objectResultChunk?.object?.field_experience).toContain('Key responsibilities:');
      expect(objectResultChunk?.object?.field_skills).toContain('Languages:');
      expect(objectResultChunk?.object?.field_motivation).toContain('Looking for growth opportunities');

      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeUndefined();
    });
  });

  describe('errorStrategy', () => {
    it('should emit error chunk when errorStrategy is not set', async () => {
      const schema = z.object({
        name: z.string().min(5),
        age: z.number().positive(),
      });

      const transformer = createObjectStreamTransformer({
        structuredOutput: { schema },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"Jo","age":-5}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeDefined();
      expect((errorChunk?.payload?.error as Error).message).toContain('Structured output validation failed');
    });

    it('should warn and not emit error chunk when errorStrategy is "warn"', async () => {
      const schema = z.object({
        name: z.string().min(5),
        age: z.number().positive(),
      });

      const mockLogger = {
        warn: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        error: vi.fn(),
      };

      const transformer = createObjectStreamTransformer({
        structuredOutput: {
          schema,
          errorStrategy: 'warn',
        },
        logger: mockLogger as any,
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"Jo","age":-5}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      // Should not have error chunk
      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeUndefined();

      // Should not have object-result chunk
      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeUndefined();

      // Should have called logger.warn
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Structured output validation failed'));
    });

    it('should use fallbackValue when errorStrategy is "fallback"', async () => {
      const schema = z.object({
        name: z.string().min(5),
        age: z.number().positive(),
      });

      const fallbackValue = { name: 'Default', age: 0 };

      const transformer = createObjectStreamTransformer({
        structuredOutput: {
          schema,
          errorStrategy: 'fallback',
          fallbackValue,
        },
      });

      const streamParts: ChunkType<typeof schema>[] = [
        {
          type: 'text-delta',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1', text: '{"name":"Jo","age":-5}' },
        },
        {
          type: 'text-end',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: { id: 'text-1' },
        },
        {
          type: 'finish',
          runId: 'test-run',
          from: ChunkFrom.AGENT,
          payload: {
            stepResult: { reason: 'stop' },
            output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
            metadata: {},
            messages: { all: [], user: [], nonUser: [] },
          },
        },
      ];

      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream(streamParts).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      // Should not have error chunk
      const errorChunk = chunks.find(c => c?.type === 'error');
      expect(errorChunk).toBeUndefined();

      // Should have object-result chunk with fallback value
      const objectResultChunk = chunks.find(c => c?.type === 'object-result');
      expect(objectResultChunk).toBeDefined();
      expect(objectResultChunk?.object).toEqual(fallbackValue);
      expect(objectResultChunk?.metadata).toEqual({ fallback: true });
    });
  });

  describe('createJsonTextStreamTransformer', () => {
    const objectChunk = (object: unknown): ChunkType<unknown> => ({
      type: 'object',
      runId: 'test-run',
      from: ChunkFrom.AGENT,
      object: object as any,
    });

    const arraySchema = z.array(z.object({ a: z.number() }));

    it('keeps array textStream valid when the first object chunk already has elements', async () => {
      // Regression test for #18758: coarse/batched provider deltas deliver the
      // array-so-far as the first object chunk, so the transformer must not
      // close the array until it knows the stream has actually ended.
      const transformer = createJsonTextStreamTransformer(arraySchema);
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream([
        objectChunk([{ a: 1 }]),
        objectChunk([{ a: 1 }, { a: 2 }]),
        objectChunk([{ a: 1 }, { a: 2 }, { a: 3 }]),
      ]).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      const text = chunks.join('');
      expect(text).toBe('[{"a":1},{"a":2},{"a":3}]');
      expect(JSON.parse(text)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    });

    it('emits a complete single-chunk array as one closed JSON string', async () => {
      const transformer = createJsonTextStreamTransformer(arraySchema);
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream([objectChunk([{ a: 1 }, { a: 2 }])]).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      expect(chunks).toEqual(['[{"a":1},{"a":2}]']);
    });

    it('emits a well-formed empty array for a single empty chunk', async () => {
      const transformer = createJsonTextStreamTransformer(arraySchema);
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream([objectChunk([])]).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      expect(chunks).toEqual(['[]']);
    });

    it('streams fine-grained array chunks incrementally', async () => {
      const transformer = createJsonTextStreamTransformer(arraySchema);
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream([
        objectChunk([]),
        objectChunk([{ a: 1 }]),
        objectChunk([{ a: 1 }, { a: 2 }]),
      ]).pipeThrough(transformer);
      const chunks = await convertAsyncIterableToArray(stream);

      expect(chunks).toEqual(['[', '{"a":1}', ',{"a":2}', ']']);
    });

    it('emits the completed version of an element that a later chunk completes in place', async () => {
      const transformer = createJsonTextStreamTransformer(arraySchema);
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream([
        objectChunk([{ a: 1 }]),
        objectChunk([{ a: 1, b: 2 }]),
        objectChunk([
          { a: 1, b: 2 },
          { a: 2, b: 4 },
        ]),
      ]).pipeThrough(transformer);
      const text = (await convertAsyncIterableToArray(stream)).join('');

      expect(text).toBe('[{"a":1,"b":2},{"a":2,"b":4}]');
    });

    it('emits the completed version of a later element completed in place', async () => {
      const transformer = createJsonTextStreamTransformer(arraySchema);
      // @ts-expect-error - web/stream readable stream type error
      const stream = convertArrayToReadableStream([
        objectChunk([]),
        objectChunk([{ a: 1 }]),
        objectChunk([{ a: 1 }, { a: 2 }]),
        objectChunk([{ a: 1 }, { a: 2, b: 3 }]),
      ]).pipeThrough(transformer);
      const text = (await convertAsyncIterableToArray(stream)).join('');

      expect(JSON.parse(text)).toEqual([{ a: 1 }, { a: 2, b: 3 }]);
    });
  });
});

// COR-1547: the durable step finalizes with the accumulator and publishes the parsed value before
// validation; a reader that holds the live schema validates that value again.
describe('StructuredOutputAccumulator', () => {
  const runId = 'test-run';
  const objectResult = (object: unknown, metadata?: { fallback?: boolean }) =>
    ({ type: 'object-result', runId, from: ChunkFrom.AGENT, object, ...(metadata ? { metadata } : {}) }) as Extract<
      ChunkType<any>,
      { type: 'object-result' }
    >;
  const textDelta = (text: string) =>
    ({ type: 'text-delta', runId, from: ChunkFrom.AGENT, payload: { id: 't', text } }) as Extract<
      ChunkType<any>,
      { type: 'text-delta' }
    >;

  describe('finalize', () => {
    it('returns the parsed value before validation next to the validated object', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ when: z.string().transform(value => value.length) }) },
      });
      const delta = textDelta('{"when":"today"}');
      accumulator.observe(delta);
      await accumulator.appendText(delta);

      const result = await accumulator.finalize('stop');

      expect(result?.raw).toEqual({ value: { when: 'today' } });
      expect(result?.chunks).toEqual([objectResult({ when: 5 })]);
      expect(result?.error).toBeUndefined();
    });

    it('returns the strict error as an identified structured-output error', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ n: z.number() }) },
      });
      const delta = textDelta('{"n":"x"}');
      accumulator.observe(delta);
      await accumulator.appendText(delta);

      const result = await accumulator.finalize('stop');

      expect(result?.error?.message).toContain('Structured output validation failed');
      expect(isStructuredOutputError(result?.error)).toBe(true);
      expect(result?.raw).toEqual({ value: { n: 'x' } });
    });

    it('carries no raw value when the answer was truncated', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ n: z.number() }), errorStrategy: 'fallback', fallbackValue: { n: 0 } },
      });
      const delta = textDelta('{"n":1}');
      accumulator.observe(delta);
      await accumulator.appendText(delta);

      const result = await accumulator.finalize('length');

      expect(result?.raw).toBeUndefined();
      expect(result?.chunks).toEqual([objectResult({ n: 0 }, { fallback: true })]);
    });
  });

  describe('revalidate', () => {
    it('validates the raw value with its own schema, so the transform runs on the raw value', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ when: z.string().transform(value => new Date(value)) }) },
      });
      const when = '2026-12-03T10:00:00.000Z';

      const produced = objectResult({ when });
      accumulator.observe(produced);
      const chunks = await accumulator.revalidate(produced, { value: { when } });

      expect(chunks).toEqual([objectResult({ when: new Date(when) })]);
    });

    it('keeps the run-log position and production time of the chunk it replaces', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ n: z.number() }) },
      });
      const produced = { ...objectResult({ n: 1 }), index: 42 };
      stampChunkProducedAt(produced, 1_000);
      accumulator.observe(produced);

      const [resolved] = await accumulator.revalidate(produced, { value: { n: 1 } });

      expect(resolved).toEqual({ ...objectResult({ n: 1 }), index: 42 });
      expect(resolved).not.toBe(produced);
      expect(getChunkProducedAt(resolved)).toBe(1_000);
    });

    it('leaves a shared raw value unchanged for the next reader when its schema mutates its input', async () => {
      const exclaim = z.preprocess(
        value => {
          const record = value as { city: string };
          record.city += '!';
          return record;
        },
        z.object({ city: z.string() }),
      );
      // On a pubsub that passes events by reference, readers in one process share the raw value.
      const raw = { value: { city: 'Paris' } };
      const first = new StructuredOutputAccumulator<any>({ structuredOutput: { schema: exclaim } });
      const second = new StructuredOutputAccumulator<any>({ structuredOutput: { schema: exclaim } });

      const [fromFirst] = await first.revalidate(objectResult({ city: 'Paris' }), raw);
      const [fromSecond] = await second.revalidate(objectResult({ city: 'Paris' }), raw);

      expect((fromFirst as { object?: unknown }).object).toEqual({ city: 'Paris!' });
      expect((fromSecond as { object?: unknown }).object).toEqual({ city: 'Paris!' });
      expect(raw).toEqual({ value: { city: 'Paris' } });
    });

    it('returns the raw value as parsed when its schema mutates its input', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: {
          schema: z.preprocess(
            value => {
              const record = value as { city: string };
              record.city += '!';
              return record;
            },
            z.object({ city: z.string() }),
          ),
        },
      });
      const delta = textDelta('{"city":"Paris"}');
      accumulator.observe(delta);
      await accumulator.appendText(delta);

      const result = await accumulator.finalize('stop');

      expect(result?.raw).toEqual({ value: { city: 'Paris' } });
      expect(result?.chunks).toEqual([objectResult({ city: 'Paris!' })]);
    });

    it('applies its own strict strategy when its schema rejects the raw value', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ n: z.number().min(10) }) },
      });

      const chunks = await accumulator.revalidate(objectResult({ n: 1 }), { value: { n: 1 } });

      expect(chunks).toHaveLength(1);
      expect(chunks[0]!.type).toBe('error');
      expect(isStructuredOutputError((chunks[0] as Extract<ChunkType<any>, { type: 'error' }>).payload.error)).toBe(
        true,
      );
    });

    it('uses its own fallback value when the producer had nothing parsed and fell back', async () => {
      const live = { at: new Date(0) };
      const accumulator = new StructuredOutputAccumulator<any>({
        structuredOutput: { schema: z.object({ at: z.date() }), errorStrategy: 'fallback', fallbackValue: live },
      });

      const chunks = await accumulator.revalidate(objectResult(undefined, { fallback: true }), {});

      expect(chunks).toEqual([objectResult(live, { fallback: true })]);
    });

    it('passes the producer chunk through when it had nothing parsed and did not fall back', async () => {
      const accumulator = new StructuredOutputAccumulator<any>({ structuredOutput: { schema: z.object({}) } });
      const chunk = objectResult({});

      expect(await accumulator.revalidate(chunk, {})).toEqual([chunk]);
    });
  });

  describe('parseFinal', () => {
    it('unwraps array elements and enum results before validation', async () => {
      const array = createOutputHandler({ schema: z.array(z.object({ a: z.number() })) });
      const enumHandler = createOutputHandler({ schema: z.enum(['red', 'green']) });

      expect(await array.parseFinal('{"elements":[{"a":1}]}')).toMatchObject({ success: true, value: [{ a: 1 }] });
      expect(await enumHandler.parseFinal('{"result":"red"}')).toMatchObject({ success: true, value: 'red' });
      expect(await enumHandler.parseFinal('"red"')).toMatchObject({ success: false });
    });

    it('reports an empty answer as a failure and unparseable text as an undefined value', async () => {
      const object = createOutputHandler({ schema: z.object({ a: z.number() }) });

      expect(await object.parseFinal('')).toMatchObject({ success: false });
      expect(await object.parseFinal('not json')).toEqual({
        success: true,
        value: undefined,
        diagnosticValue: 'not json',
      });
    });
  });
});

// COR-1547: the transformer replaces an object-result another process built with its own result.
describe('createObjectStreamTransformer with a produced object-result', () => {
  it('validates the producer raw value instead of trusting its object', async () => {
    const when = '2026-12-03T10:00:00.000Z';
    const produced = {
      type: 'object-result',
      runId: 'test-run',
      from: ChunkFrom.AGENT,
      object: { when },
    } as ChunkType<any>;
    markProducedObjectResult(produced, { value: { when } });
    const transformer = createObjectStreamTransformer<any>({
      structuredOutput: { schema: z.object({ when: z.string().transform(value => new Date(value)) }) },
    });

    // @ts-expect-error - web/stream readable stream type error
    const out = await convertAsyncIterableToArray(convertArrayToReadableStream([produced]).pipeThrough(transformer));

    expect(out).toEqual([{ ...produced, object: { when: new Date(when) } }]);
  });
});
