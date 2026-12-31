import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { it, expect } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import type { Processor } from '../../../../processors';
import { createTool } from '../../../../tools';
import {
  runLoopScenario,
  useLoopScenarioAimock,
  describeForAllEngines,
  isDurableEngineVariant,
} from '../aimock-scenario';

/**
 * Regression class: structured output composed with a tool loop.
 *
 * The loop runs a tool turn, then produces a final structured object validated
 * against a schema. This pins the composition of tool execution and structured
 * output, which is easy to break when either path changes.
 */
describeForAllEngines(
  'AIMock loop scenario: structured output',
  engine => {
    const getMock = useLoopScenarioAimock();

    it('returns a schema-valid object after a tool turn', async () => {
      const lookupTool = createTool({
        id: 'lookup_status',
        description: 'Look up a status payload for a query.',
        inputSchema: z.object({ query: z.string() }),
        outputSchema: z.object({ status: z.string() }),
        execute: async ({ query }) => ({ status: `STATUS_OK:${query}` }),
      });

      const schema = z.object({
        query: z.string(),
        status: z.string(),
      });

      const { output, requests } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Look up alpha and report the structured result.',
        tools: { lookup_status: lookupTool },
        stopWhen: stepCountIs(5),
        structuredOutput: { schema },
        fixtures: llm => {
          // Turn 1: the main model calls the tool.
          llm.on(
            { endpoint: 'chat', hasToolResult: false },
            { toolCalls: [{ id: 'call_lookup_alpha', name: 'lookup_status', arguments: { query: 'alpha' } }] },
          );
          // Turn 2: after the tool result, the request carries a json_schema
          // response format (structured output is applied inline on the main
          // model for OpenAI). The model returns the schema-valid JSON object as
          // its content.
          llm.on(
            { endpoint: 'chat', hasToolResult: true },
            { content: JSON.stringify({ query: 'alpha', status: 'STATUS_OK:alpha' }) },
          );
        },
      });

      // Two model turns: the tool call, then the structured-object turn.
      expect(requests.length).toBeGreaterThanOrEqual(2);

      // The tool result is plumbed back into the structured-object turn.
      const turn2Messages = (requests[1]?.body as any)?.messages ?? [];
      const toolMessage = turn2Messages.find((m: any) => m.role === 'tool');
      expect(JSON.stringify(toolMessage?.content)).toContain('STATUS_OK:alpha');

      const object = await (output as unknown as { object: Promise<unknown> }).object;
      expect(schema.parse(object)).toEqual({ query: 'alpha', status: 'STATUS_OK:alpha' });
    });

    // COR-1547: the object must match the text the caller was shown. A processor that redacts the
    // answer text redacts the object too, on every engine, including where the producer builds it.
    it('builds the object from the answer text after an output processor rewrote it', async () => {
      const schema = z.object({ city: z.string(), owner: z.string() });
      const answer = JSON.stringify({ city: 'Paris', owner: 'alice@example.com' });
      const redactEmail: Processor = {
        id: 'redact-email',
        processOutputStream: async ({ part }) =>
          part.type === 'text-delta'
            ? {
                ...part,
                payload: { ...part.payload, text: part.payload.text.replace('alice@example.com', '[redacted]') },
              }
            : part,
      };
      // One delta, so the value the processor rewrites never splits across chunks.
      const model = new MockLanguageModelV2({
        doStream: async () => ({
          stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'r-1', modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: answer },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        }),
      }) as LanguageModelV2;

      const { output } = await runLoopScenario({
        engine,
        llm: getMock(),
        model: () => model,
        prompt: 'Who owns the Paris office?',
        structuredOutput: { schema },
        agentOutputProcessors: [redactEmail],
        fixtures: () => {},
      });

      expect(await output.text).toBe(JSON.stringify({ city: 'Paris', owner: '[redacted]' }));
      expect(await output.object).toEqual({ city: 'Paris', owner: '[redacted]' });
    });

    // COR-1547: an output processor's processOutputStep runs after the model stream, so the rejected
    // attempt's object-result is already out when it asks for a retry, on plain as on the durable
    // engines. The retry's step-finish tells readers to drop it, so the caller's object and the
    // saved message come from the accepted attempt.
    it('keeps the accepted object when processOutputStep rejects an answer and retries', async () => {
      const llm = getMock();
      const rejected = { city: 'Lyon' };
      const accepted = { city: 'Paris' };
      const rejectFirstAnswer: Processor = {
        id: 'reject-first-answer',
        processOutputStep: async ({ abort, retryCount, messageList }) => {
          if (retryCount === 0) abort('Answer rejected, please regenerate', { retry: true });
          return messageList;
        },
      };
      const memory = new MockMemory();

      const { output, chunks } = await runLoopScenario({
        engine,
        llm,
        prompt: 'Which city?',
        structuredOutput: { schema: z.object({ city: z.string() }) },
        outputProcessors: [rejectFirstAnswer],
        maxProcessorRetries: 2,
        memory,
        threadId: 'retry-thread',
        resourceId: 'retry-user',
        collectChunks: true,
        fixtures: m => {
          m.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: JSON.stringify(rejected) });
          m.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: JSON.stringify(accepted) });
        },
      });

      expect(await output.object).toEqual(accepted);
      const frames = chunks
        .filter(chunk => chunk.type === 'object-result' || chunk.type === 'step-finish')
        .map(chunk =>
          chunk.type === 'object-result'
            ? (chunk as { object?: { city?: string } }).object?.city
            : `step-finish:${(chunk as { payload: { stepResult: { reason: string } } }).payload.stepResult.reason}`,
        );
      expect(frames).toEqual(['Lyon', 'step-finish:retry', 'Paris', 'step-finish:stop']);

      const { messages } = await memory.recall({ threadId: 'retry-thread', resourceId: 'retry-user' });
      const assistant = messages.filter(message => message.role === 'assistant');
      expect(assistant.map(message => message.content.metadata?.structuredOutput)).toEqual([accepted]);
    });

    // COR-1547: an answer processOutputStep accepts gets its object-result before the step ends on
    // every engine; the durable engines publish it once processOutputStep has accepted the answer.
    it('emits the accepted object before step-finish when processOutputStep accepts the answer', async () => {
      const accepted = { city: 'Paris' };
      const acceptAnswer: Processor = {
        id: 'accept-answer',
        processOutputStep: async ({ messageList }) => messageList,
      };

      const { output, chunks } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Which city?',
        structuredOutput: { schema: z.object({ city: z.string() }) },
        outputProcessors: [acceptAnswer],
        collectChunks: true,
        fixtures: m => {
          m.on({ endpoint: 'chat' }, { content: JSON.stringify(accepted) });
        },
      });

      const frames = chunks
        .filter(chunk => ['object-result', 'step-finish', 'finish'].includes(chunk.type))
        .map(chunk =>
          chunk.type === 'object-result'
            ? (chunk as { object?: { city?: string } }).object?.city
            : `${chunk.type}:${(chunk as { payload: { stepResult: { reason: string } } }).payload.stepResult.reason}`,
        );
      expect(frames).toEqual(['Paris', 'step-finish:stop', 'finish:stop']);
      expect(await output.object).toEqual(accepted);
    });

    /**
     * Runs one answer that a processor rejects, and returns what the caller saw: the structured
     * result and step frames, the object, the finish reason, the saved assistant messages and the
     * number of model requests.
     */
    async function runRejectedAnswer({
      content = JSON.stringify({ city: 'Lyon' }),
      structuredOutput = { schema: z.object({ city: z.string() }) },
      outputProcessors,
      inputProcessors,
      maxProcessorRetries,
      model,
    }: {
      content?: string;
      /** A model to use instead of the AIMock one, for stream parts AIMock cannot produce. */
      model?: LanguageModelV2;
      structuredOutput?: { schema: z.ZodType; errorStrategy?: 'fallback'; fallbackValue?: unknown };
      outputProcessors?: Processor[];
      inputProcessors?: Processor[];
      maxProcessorRetries?: number;
    }) {
      const memory = new MockMemory();
      const { output, chunks, requests } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Which city?',
        structuredOutput: structuredOutput as { schema: z.ZodType },
        ...(model ? { model: () => model } : {}),
        ...(outputProcessors ? { outputProcessors } : {}),
        ...(inputProcessors ? { inputProcessors } : {}),
        ...(maxProcessorRetries === undefined ? {} : { maxProcessorRetries }),
        memory,
        threadId: 'rejected-thread',
        resourceId: 'rejected-user',
        collectChunks: true,
        fixtures: m => {
          m.on({ endpoint: 'chat' }, { content });
        },
      });

      const frames = chunks
        .filter(chunk => ['object-result', 'step-finish', 'finish', 'tripwire', 'error'].includes(chunk.type))
        .map(chunk =>
          chunk.type === 'object-result'
            ? (chunk as { object?: { city?: string } }).object?.city
            : chunk.type === 'step-finish' || chunk.type === 'finish'
              ? `${chunk.type}:${(chunk as { payload: { stepResult: { reason: string } } }).payload.stepResult.reason}`
              : chunk.type === 'tripwire'
                ? `tripwire:${(chunk as { payload: { reason: string } }).payload.reason}`
                : chunk.type,
        );
      const { messages } = await memory.recall({ threadId: 'rejected-thread', resourceId: 'rejected-user' });
      return {
        frames,
        object: await output.object,
        finishReason: await output.finishReason,
        saved: messages.filter(message => message.role === 'assistant'),
        requests: requests.length,
      };
    }

    /** An output processor whose processOutputStep rejects every answer. */
    const rejectEveryAnswer = (options?: { retry: true }): Processor => ({
      id: 'reject-every-answer',
      processOutputStep: async ({ abort }) => {
        abort('Answer rejected', options);
      },
    });

    // An answer rejected for good, after the model stream ended. On plain the rejected answer's
    // object-result is already out by then: plain emits structured output as the model finishes.
    // The durable engines hold the result until the answer is settled, so a rejected answer
    // publishes none. Known difference, kept until COR-1709 decides what plain should do. The
    // durable engines' frames are plain's without the rejected answer's object-result.
    const isDurable = isDurableEngineVariant(engine);
    /** The expected frames: plain's, minus the rejected answers' results on the durable engines. */
    const rejectedFrames = (plain: Array<string | undefined>, rejected: string) =>
      isDurable ? plain.filter(frame => frame !== rejected) : plain;

    it('publishes a blocked answer as a final object only on plain (COR-1709)', async () => {
      const result = await runRejectedAnswer({ outputProcessors: [rejectEveryAnswer()] });

      expect(result.frames).toEqual(rejectedFrames(['Lyon', 'step-finish:tripwire', 'finish:tripwire'], 'Lyon'));
      expect(result.finishReason).toBe('tripwire');
      // Plain settles `output.object` with the blocked answer (it only drops it for a retry).
      expect(result.object).toEqual(isDurable ? undefined : { city: 'Lyon' });
      expect(result.saved).toEqual([]);
    });

    // A retry request that cannot be honored ends the run like a rejection without retry. Plain
    // still emits the rejected answer's object-result but drops it from `output.object`, because
    // the tripwire carries the retry flag. The durable engines publish none.
    it('treats a retry request with no retries allowed as a rejection (COR-1709)', async () => {
      const result = await runRejectedAnswer({ outputProcessors: [rejectEveryAnswer({ retry: true })] });

      expect(result.requests).toBe(1);
      expect(result.frames).toEqual(rejectedFrames(['Lyon', 'step-finish:tripwire', 'finish:tripwire'], 'Lyon'));
      expect(result.finishReason).toBe('tripwire');
      expect(result.object).toBeUndefined();
      expect(result.saved).toEqual([]);
    });

    // With one retry allowed, the first rejection retries: its result is published on every engine
    // and dropped by the retry's step-finish, as plain does. The second rejection has no retries
    // left, so it ends the run, and the durable engines publish no result for it.
    it('treats a retry request after the last allowed retry as a rejection (COR-1709)', async () => {
      const result = await runRejectedAnswer({
        outputProcessors: [rejectEveryAnswer({ retry: true })],
        maxProcessorRetries: 1,
      });

      expect(result.requests).toBe(2);
      expect(result.frames).toEqual(
        isDurable
          ? ['Lyon', 'step-finish:retry', 'step-finish:tripwire', 'finish:tripwire']
          : ['Lyon', 'step-finish:retry', 'Lyon', 'step-finish:tripwire', 'finish:tripwire'],
      );
      expect(result.finishReason).toBe('tripwire');
      expect(result.object).toBeUndefined();
      expect(result.saved).toEqual([]);
    });

    // A fallback takes the place of an answer that does not validate. When processOutputStep then
    // rejects the answer, the durable engines publish no fallback either.
    it('publishes no fallback for a blocked answer on the durable engines (COR-1709)', async () => {
      const result = await runRejectedAnswer({
        content: 'not json',
        structuredOutput: {
          schema: z.object({ city: z.string() }),
          errorStrategy: 'fallback',
          fallbackValue: { city: 'unknown' },
        },
        outputProcessors: [rejectEveryAnswer()],
      });

      expect(result.frames).toEqual(rejectedFrames(['unknown', 'step-finish:tripwire', 'finish:tripwire'], 'unknown'));
      expect(result.finishReason).toBe('tripwire');
      expect(result.object).toEqual(isDurable ? undefined : { city: 'unknown' });
      expect(result.saved).toEqual([]);
    });

    // processLLMResponse runs after the model stream too, and its tripwire ends the run before
    // processOutputStep. The durable engines publish no result for that answer either.
    it('publishes no object for an answer processLLMResponse blocks on the durable engines (COR-1709)', async () => {
      const result = await runRejectedAnswer({
        inputProcessors: [
          {
            id: 'reject-response',
            processLLMResponse: async ({ abort }) => {
              abort('Response rejected');
            },
          },
        ],
      });

      expect(result.frames).toEqual(rejectedFrames(['Lyon', 'tripwire:Response rejected'], 'Lyon'));
      expect(result.object).toBeUndefined();
      expect(result.saved).toEqual([]);
    });

    // A processToolResult tripwire on a provider-executed tool result stops the step's stream. The
    // text before it is narration, not the answer, so it must not be judged against the schema: the
    // caller gets the processor's rejection, as on plain, and no validation error in its place.
    it('reports a tool-result tripwire instead of validating the narration before it', async () => {
      const model = new MockLanguageModelV2({
        doStream: async () => ({
          stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'r-1', modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'Checking inventory...' },
            { type: 'text-end', id: 't' },
            {
              type: 'tool-call',
              toolCallId: 'ws-1',
              toolName: 'web_search',
              input: '{"q":"stock"}',
              providerExecuted: true,
            },
            {
              type: 'tool-result',
              toolCallId: 'ws-1',
              toolName: 'web_search',
              result: { hits: 1 },
              providerExecuted: true,
            } as LanguageModelV2StreamPart,
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        }),
      }) as LanguageModelV2;

      const result = await runRejectedAnswer({
        model,
        outputProcessors: [
          {
            id: 'reject-tool-result',
            processToolResult: async ({ abort }) => {
              abort('Tool result rejected');
            },
          },
        ],
      });

      expect(result.frames).toEqual(['tripwire:Tool result rejected']);
      expect(result.object).toBeUndefined();
      expect(result.saved).toEqual([]);
    });

    // COR-1547: each model attempt builds its own object. An attempt whose stream fails after part of
    // the answer must leave nothing of that part in the object the retried attempt produces. Only the
    // durable engines retry the same model after a mid-stream error; plain does not, so it is skipped.
    const itOnDurableEngines = isDurableEngineVariant(engine) ? it : it.skip;
    itOnDurableEngines(
      'builds the object from the retried attempt only after a model stream fails mid-answer',
      async () => {
        const answer = { city: 'Paris', forecast: 'sunny' };
        let calls = 0;
        const model = new MockLanguageModelV2({
          doStream: async () => {
            calls++;
            const parts: LanguageModelV2StreamPart[] =
              calls === 1
                ? [
                    { type: 'text-start', id: 't' },
                    { type: 'text-delta', id: 't', delta: '{"city":"Lyon","forecast":"ra' },
                    { type: 'error', error: new Error('connection reset') },
                  ]
                : [
                    { type: 'text-start', id: 't' },
                    { type: 'text-delta', id: 't', delta: JSON.stringify(answer) },
                    { type: 'text-end', id: 't' },
                    {
                      type: 'finish',
                      finishReason: 'stop',
                      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                    },
                  ];
            return {
              stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
                { type: 'stream-start', warnings: [] },
                { type: 'response-metadata', id: `r-${calls}`, modelId: 'mock', timestamp: new Date(0) },
                ...parts,
              ]),
              rawCall: { rawPrompt: null, rawSettings: {} },
            };
          },
        }) as LanguageModelV2;

        const { output, chunks } = await runLoopScenario({
          engine,
          llm: getMock(),
          model: () => model,
          errorProcessors: [],
          maxRetries: 1,
          prompt: 'Report the forecast.',
          structuredOutput: { schema: z.object({ city: z.string(), forecast: z.string() }) },
          collectChunks: true,
          fixtures: () => {},
        });

        expect(calls).toBe(2);
        expect(await output.object).toEqual(answer);
        const results = chunks.filter(chunk => chunk.type === 'object-result');
        expect(results.map(chunk => (chunk as { object?: unknown }).object)).toEqual([answer]);
        expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);

        // Partial objects stream live, so the failed attempt's partials have already reached the
        // reader when the stream fails. Every partial after the retry's step-start, which tells the
        // reader to drop the failed attempt, comes from the retried answer.
        const retryStart = chunks.map(chunk => chunk.type).lastIndexOf('step-start');
        const partialsBefore = chunks.slice(0, retryStart).filter(chunk => chunk.type === 'object');
        const partialsAfter = chunks.slice(retryStart).filter(chunk => chunk.type === 'object');
        expect(partialsBefore.map(chunk => (chunk as { object?: { city?: string } }).object?.city)).toEqual(['Lyon']);
        expect(partialsAfter.map(chunk => (chunk as { object?: unknown }).object)).toEqual([answer]);
      },
    );
  },
  {},
);
