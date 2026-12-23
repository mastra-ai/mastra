import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { it, expect, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../../events/event-emitter';
import { MockMemory } from '../../../../memory/mock';
import type { Processor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';

const RESOURCE = 'structured-output-validation-failure';
const RUN_SCHEMA = z.object({ name: z.string() });

/**
 * Regression class: structured output schema validation failures.
 *
 * When the model returns JSON that violates the schema, the stream should
 * emit an error chunk with detailed validation information. This pins the
 * error path for structured output validation, ensuring consumers get
 * actionable error messages.
 */
/** Delivers every event as a JSON copy, as a pubsub that reaches other processes does. */
class JsonEventEmitterPubSub extends EventEmitterPubSub {
  /** Publishes a JSON round trip of `event`, so no subscriber shares an object with the publisher. */
  override publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

describeForAllEngines('AIMock loop scenario: structured output validation failure', engine => {
  const getMock = useLoopScenarioAimock();

  it('emits error chunk with validation details and rejects the object promise when schema validation fails', async () => {
    const schema = z.object({
      name: z.string().min(3),
      age: z.number().positive(),
      email: z.string().email(),
    });

    const { chunks, output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      // Model retries are allowed, so a validation failure thrown into the retry path would show up
      // as more than one request below.
      maxRetries: 2,
      prompt: 'Extract user data from the text.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      collectChunks: true,
      fixtures: llm => {
        // Model returns invalid JSON that violates schema constraints
        llm.on({ endpoint: 'chat' }, { content: '{"name":"Jo","age":-5,"email":"invalid"}' });
      },
    });

    // Should have an error chunk with validation details
    const errorChunk = chunks?.find(c => c?.type === 'error');
    expect(errorChunk).toBeDefined();

    const errorMessage = (errorChunk?.payload?.error as Error)?.message || '';
    expect(errorMessage).toContain('Structured output validation failed');

    // Should include field-specific validation errors
    expect(errorMessage).toContain('name');
    expect(errorMessage).toContain('age');
    expect(errorMessage).toContain('email');

    // The object promise rejects with the same validation error instead of resolving.
    const object = (output as unknown as { object: Promise<unknown> }).object;
    await expect(object).rejects.toThrow('Structured output validation failed');

    // COR-1547 (D1): every engine fails the step on the failure, as plain does. The model is called
    // once (no model retry or fallback for a validation failure), and the error precedes the step's end.
    expect(requests).toHaveLength(1);
    const types = chunks.map(chunk => chunk.type);
    expect(types.filter(type => type === 'error')).toHaveLength(1);
    expect(types.indexOf('error')).toBeLessThan(types.indexOf('step-finish'));
    expect(await output.finishReason).toBe('error');
  });

  // COR-1547 (D1): sending the request to the next model would only get another answer to the same
  // prompt, so a validation failure ends the step on the first model, as on plain.
  it('does not fall back to the next model after a validation failure', async () => {
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url.replace(/\/+$/, '')}/v1` });
    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      errorProcessors: [],
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema: z.object({ name: z.string().min(3) }) },
      model: () => [
        { id: 'primary-model', model: openai.chat('primary-model'), maxRetries: 0 },
        { id: 'fallback-model', model: openai.chat('fallback-model'), maxRetries: 0 },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', model: 'primary-model' }, { content: '{"name":"Jo"}' });
        llm.on({ endpoint: 'chat', model: 'fallback-model' }, { content: '{"name":"Joanna"}' });
      },
    });

    await expect(output.object).rejects.toThrow('Structured output validation failed');
    expect(requests.map(request => (request.body as { model?: string } | undefined)?.model)).toEqual(['primary-model']);
  });

  /**
   * Runs a step that streams the start of an answer and a tool input without its final call, then
   * stops on the length limit, so structured output reports the answer as truncated.
   * @param options.toolInput - The tool input the model streams
   * @param options.optionalToolInput - Whether every tool input field is optional, so empty args still run the tool
   * @param options.stepOverrides - prepareStep or input processors that give the step its own options
   * @param options.agentOutputProcessors - Output processors on the agent, which run on the step
   * @param options.pubsub - The transport of the run's stream, for engines that take one
   * @param options.memory - Memory the run saves its thread to, under `threadId`
   * @param options.threadId - The thread the run saves to
   */
  async function runTruncatedStepWithToolInput({
    text = '{"name":"Jo',
    toolInput = '{"query":"ad',
    agentOutputProcessors,
    pubsub,
    memory,
    threadId,
    optionalToolInput,
    stepOverrides,
  }: {
    text?: string;
    toolInput?: string;
    optionalToolInput?: boolean;
    stepOverrides?: Pick<Parameters<typeof runLoopScenario>[0], 'prepareStep' | 'inputProcessors'>;
    agentOutputProcessors?: Processor[];
    pubsub?: EventEmitterPubSub;
    memory?: MockMemory;
    threadId?: string;
  } = {}) {
    let executed = 0;
    const lookup = createTool({
      id: 'lookup',
      description: 'Look something up.',
      inputSchema: optionalToolInput ? z.object({ query: z.string().optional() }) : z.object({ query: z.string() }),
      execute: async () => {
        executed++;
        return { found: true };
      },
    });
    const model = new MockLanguageModelV2({
      doStream: async () => ({
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'r-1', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: text },
          { type: 'text-end', id: 't' },
          { type: 'tool-input-start', id: 'call-1', toolName: 'lookup' },
          { type: 'tool-input-delta', id: 'call-1', delta: toolInput },
          { type: 'tool-input-end', id: 'call-1' },
          { type: 'finish', finishReason: 'length', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      }),
    }) as LanguageModelV2;

    const { output, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      model: () => model,
      errorProcessors: [],
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(2),
      tools: { lookup },
      structuredOutput: { schema: RUN_SCHEMA },
      collectChunks: true,
      ...(agentOutputProcessors ? { agentOutputProcessors } : {}),
      ...(pubsub ? { pubsub } : {}),
      ...(memory ? { memory, threadId, resourceId: RESOURCE } : {}),
      ...stepOverrides,
      fixtures: () => {},
    });
    return { output, chunks, executed: () => executed };
  }

  // COR-1547: the reader learns that a step failed structured output from the error the producer
  // publishes, and then drops the tool inputs it still holds as pending, as plain does. The
  // structured-output identity of that error does not survive the pubsub, so the stream adapter
  // registers it again. Here an output processor on the step drops the `tool-call` part, so the
  // reader holds the streamed input when the error arrives. Without the registration it would turn
  // that input into a call.
  it('records no tool call from a pending tool input when the step fails structured output', async () => {
    const { output, chunks } = await runTruncatedStepWithToolInput({
      toolInput: '{"query":"ad"}',
      agentOutputProcessors: [
        { id: 'drop-tool-calls', processOutputStream: async ({ part }) => (part.type === 'tool-call' ? null : part) },
      ],
      pubsub: new JsonEventEmitterPubSub(),
    });

    expect(chunks.filter(chunk => chunk.type === 'error')).toHaveLength(1);
    expect(chunks.filter(chunk => chunk.type === 'tool-call')).toEqual([]);
    expect(await output.toolCalls).toEqual([]);
  });

  // COR-1547 (D1): the failed step ends the run, so a tool input it streamed never runs, as on plain.
  // Before D1 the durable engines ran it with the arguments that had arrived (`{}` here).
  it('runs no tool from a step that failed structured output validation', async () => {
    const { output, chunks, executed } = await runTruncatedStepWithToolInput();

    expect(chunks.filter(chunk => chunk.type === 'error')).toHaveLength(1);
    expect(await output.finishReason).toBe('error');
    expect(executed()).toBe(0);
  });

  // On plain, the structured-output error reaches the step's stream before its finish, so the
  // stream drops the pending tool input instead of turning it into a call. A durable step validates
  // after its model stream ended, so it holds a call built from truncated tool input until it has
  // validated the answer, and drops it when the step fails (COR-1706): neither the run stream nor
  // the saved thread may hold a call with empty args.
  it('records no tool call from a step that failed structured output validation', async () => {
    const memory = new MockMemory();
    const threadId = `truncated-tool-input-${engine}`;
    const { output, chunks } = await runTruncatedStepWithToolInput({ memory, threadId });

    expect(chunks.filter(chunk => chunk.type === 'tool-call')).toEqual([]);
    expect(await output.toolCalls).toEqual([]);

    // The step's answer and its error are saved together, so once the error part is saved the
    // assistant message is complete.
    const assistantParts = await vi.waitFor(async () => {
      const { messages } = await memory.recall({ threadId, resourceId: RESOURCE });
      const parts = messages.filter(message => message.role === 'assistant').flatMap(message => message.content.parts);
      expect(parts.some(part => part.type === 'error')).toBe(true);
      return parts;
    });
    expect(assistantParts.filter(part => part.type === 'tool-invocation')).toEqual([]);
  });

  // A step may set its own structured-output schema through prepareStep or an input processor, even
  // the run's own schema object. Plain validates the step with it; durable steps skipped validation
  // whenever the step's schema was not the run's persisted one, so they ran the truncated call with
  // empty args and finished with `length` (COR-1760).
  const stepSchemaOverrides = {
    'prepareStep returning a new schema': () => ({
      prepareStep: async () => ({ structuredOutput: { schema: z.object({ name: z.string() }) } }),
    }),
    'prepareStep returning the run schema': (runSchema: unknown) => ({
      prepareStep: async () => ({ structuredOutput: { schema: runSchema } }),
    }),
    'an input processor': () => ({
      inputProcessors: [
        {
          id: 'step-schema',
          processInputStep: async () => ({ structuredOutput: { schema: z.object({ name: z.string() }) } }),
        },
      ],
    }),
  } as const;
  for (const [name, overrides] of Object.entries(stepSchemaOverrides)) {
    it(`runs and records no truncated tool call when ${name} sets the step's schema`, async () => {
      const memory = new MockMemory();
      const threadId = `step-schema-${name}-${engine}`;
      const { output, chunks, executed } = await runTruncatedStepWithToolInput({
        memory,
        threadId,
        optionalToolInput: true,
        stepOverrides: overrides(RUN_SCHEMA),
      });

      expect(await output.finishReason).toBe('error');
      expect(executed()).toBe(0);
      expect(chunks.filter(chunk => chunk.type === 'tool-call')).toEqual([]);
      const assistantParts = await vi.waitFor(async () => {
        const parts = await savedAssistantParts(memory, threadId);
        expect(parts.some(part => part.type === 'error')).toBe(true);
        return parts;
      });
      expect(assistantParts.filter(part => part.type === 'tool-invocation')).toEqual([]);
    });
  }

  const answerModel = (answer: string) =>
    new MockLanguageModelV2({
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

  // The step is judged and shaped by its own schema, not the run's, as on plain: the caller gets the
  // object the step's schema built, and an answer only the run's schema accepts fails. Durable
  // readers validated the producer's raw value with the run's schema instead (COR-1760).
  const titleSchemaOverrides = {
    prepareStep: () => ({
      prepareStep: async () => ({ structuredOutput: { schema: z.object({ title: z.string() }) } }),
    }),
    'an input processor': () => ({
      inputProcessors: [
        {
          id: 'step-schema',
          processInputStep: async () => ({ structuredOutput: { schema: z.object({ title: z.string() }) } }),
        } satisfies Processor,
      ],
    }),
  } as const;
  const runAnswer = (answer: string, overrides: object) =>
    runLoopScenario({
      engine,
      llm: getMock(),
      model: () => answerModel(answer),
      errorProcessors: [],
      prompt: 'Extract the title.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema: RUN_SCHEMA },
      ...overrides,
      fixtures: () => {},
    });
  for (const [name, overrides] of Object.entries(titleSchemaOverrides)) {
    it(`returns the object the schema ${name} set for the step builds`, async () => {
      for (const answer of ['{"title":"Dune"}', '{"name":"Jo","title":"Dune"}']) {
        const { output } = await runAnswer(answer, overrides());
        expect(await output.finishReason).toBe('stop');
        expect(await output.object).toEqual({ title: 'Dune' });
      }
    });

    it(`fails an answer the schema ${name} set for the step rejects`, async () => {
      const { output } = await runAnswer('{"name":"Jo"}', overrides());
      expect(await output.finishReason).toBe('error');
      await expect(output.object).rejects.toThrow('Structured output validation failed');
    });
  }

  it("returns the object the run's schema builds when no step sets its own", async () => {
    const { output } = await runAnswer('{"name":"Jo","title":"Dune"}', {});
    expect(await output.finishReason).toBe('stop');
    expect(await output.object).toEqual({ name: 'Jo' });
  });

  it('returns the fallback value of the schema a step set when the answer fails it', async () => {
    const { output } = await runAnswer('{"name":"Jo"}', {
      prepareStep: async () => ({
        structuredOutput: {
          schema: z.object({ title: z.string() }),
          errorStrategy: 'fallback',
          fallbackValue: { title: 'Untitled' },
        },
      }),
    });
    expect(await output.finishReason).toBe('stop');
    expect(await output.object).toEqual({ title: 'Untitled' });
  });

  // A step may keep the caller's schema and change only how a failed answer is handled. Plain uses
  // the step's errorStrategy and fallbackValue; durable used the run's.
  it("uses the error handling a step sets alongside the caller's schema", async () => {
    const fallbackStep = {
      prepareStep: async () => ({
        structuredOutput: { schema: RUN_SCHEMA, errorStrategy: 'fallback', fallbackValue: { name: 'Anon' } },
      }),
    };
    const failed = await runAnswer('{"title":"Dune"}', fallbackStep);
    expect(await failed.output.finishReason).toBe('stop');
    expect(await failed.output.object).toEqual({ name: 'Anon' });

    const valid = await runAnswer('{"name":"Jo"}', fallbackStep);
    expect(await valid.output.finishReason).toBe('stop');
    expect(await valid.output.object).toEqual({ name: 'Jo' });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      model: () => answerModel('{"title":"Dune"}'),
      errorProcessors: [],
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema: RUN_SCHEMA, errorStrategy: 'fallback', fallbackValue: { name: 'Anon' } },
      prepareStep: async () => ({ structuredOutput: { schema: RUN_SCHEMA, errorStrategy: 'strict' } }),
      fixtures: () => {},
    });
    expect(await output.finishReason).toBe('error');
    await expect(output.object).rejects.toThrow('Structured output validation failed');
  });

  // With a structuring model the main model answers in prose and the structuring model builds the
  // object, so the producer must not validate the prose itself when a step sets its own schema.
  it('builds the object with the structuring model when a step sets its own schema', async () => {
    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      model: () => answerModel('Jo wrote Dune'),
      errorProcessors: [],
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema: RUN_SCHEMA, model: answerModel('{"name":"Jo","title":"Dune"}') },
      prepareStep: async ({ structuredOutput }: { structuredOutput?: object }) => ({
        structuredOutput: { ...structuredOutput, schema: z.object({ title: z.string() }) },
      }),
      fixtures: () => {},
    });
    expect(await output.finishReason).toBe('stop');
    expect(await output.object).toEqual({ name: 'Jo' });
  });

  // A durable step judges the answer its output processors produced, so whether a truncated tool
  // input becomes a call depends on that answer, as on plain (COR-1706).
  const savedAssistantParts = async (memory: MockMemory, threadId: string) => {
    const { messages } = await memory.recall({ threadId, resourceId: RESOURCE });
    return messages.filter(message => message.role === 'assistant').flatMap(message => message.content.parts);
  };

  it('records no tool call when an output processor turns blank text into an answer that fails validation', async () => {
    const memory = new MockMemory();
    const threadId = `processor-fills-text-${engine}`;
    const { output, chunks } = await runTruncatedStepWithToolInput({
      text: ' ',
      memory,
      threadId,
      agentOutputProcessors: [
        {
          id: 'fill-text',
          processOutputStream: async ({ part }) =>
            part.type === 'text-delta' ? { ...part, payload: { ...part.payload, text: '{"name":"Jo' } } : part,
        },
      ],
    });

    expect(chunks.filter(chunk => chunk.type === 'error')).toHaveLength(1);
    expect(chunks.filter(chunk => chunk.type === 'tool-call')).toEqual([]);
    expect(await output.toolCalls).toEqual([]);
    const parts = await vi.waitFor(async () => {
      const parts = await savedAssistantParts(memory, threadId);
      expect(parts.some(part => part.type === 'error')).toBe(true);
      return parts;
    });
    expect(parts.filter(part => part.type === 'tool-invocation')).toEqual([]);
  });

  // A durable step's output processors see the call it built from truncated tool input; plain builds
  // that call after its processors ran, so there they never see it. On a durable step, text a
  // processor publishes in place of the call is part of the answer and must be validated: a
  // truncated answer with text fails.
  it('validates text an output processor publishes in place of a truncated tool call', async () => {
    const { output, chunks } = await runTruncatedStepWithToolInput({
      text: ' ',
      agentOutputProcessors: [
        {
          id: 'call-to-text',
          processOutputStream: async ({ part }) =>
            part.type === 'tool-call'
              ? {
                  type: 'text-delta',
                  runId: part.runId,
                  from: part.from,
                  payload: { id: 'text-2', text: '{"name":"Jo' },
                }
              : part,
        },
      ],
    });

    if (engine !== 'normal' && engine !== 'fs') {
      expect(
        chunks
          .filter(chunk => chunk.type === 'text-delta')
          .map(chunk => chunk.payload.text)
          .join(''),
      ).toBe(' {"name":"Jo');
      const errors = chunks.filter(chunk => chunk.type === 'error');
      expect(errors).toHaveLength(1);
      expect(JSON.stringify(errors[0])).toContain('STRUCTURED_OUTPUT_TRUNCATED');
      expect(chunks.filter(chunk => chunk.type === 'tool-call')).toEqual([]);
      expect(await output.finishReason).toBe('error');
    } else {
      expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
      expect(await output.finishReason).toBe('length');
    }
  });

  it('keeps the tool call when an output processor removes the text that would fail validation', async () => {
    const memory = new MockMemory();
    const threadId = `processor-blanks-text-${engine}`;
    const { output, chunks } = await runTruncatedStepWithToolInput({
      memory,
      threadId,
      agentOutputProcessors: [
        { id: 'drop-text', processOutputStream: async ({ part }) => (part.type === 'text-delta' ? null : part) },
      ],
    });

    expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
    expect(await output.finishReason).toBe('length');
    expect(chunks.filter(chunk => chunk.type === 'tool-call')).toHaveLength(1);
    // The streamed input is cut off, so the call is reported as failed instead of run with `{}`.
    expect(chunks.filter(chunk => chunk.type === 'tool-error')).toHaveLength(1);
    expect(chunks.filter(chunk => chunk.type === 'tool-result')).toEqual([]);
    expect(await output.toolCalls).toHaveLength(1);
    const parts = await vi.waitFor(async () => {
      const parts = await savedAssistantParts(memory, threadId);
      expect(parts.some(part => part.type === 'tool-invocation')).toBe(true);
      return parts;
    });
    expect(parts.filter(part => part.type === 'tool-invocation')).toHaveLength(1);
  });

  it('does not run a tool whose streamed input is cut off, even when every field is optional (#32385)', async () => {
    const { chunks, executed } = await runTruncatedStepWithToolInput({
      optionalToolInput: true,
      agentOutputProcessors: [
        { id: 'drop-text', processOutputStream: async ({ part }) => (part.type === 'text-delta' ? null : part) },
      ],
    });

    expect(executed()).toBe(0);
    expect(chunks.filter(chunk => chunk.type === 'tool-error')).toHaveLength(1);
  });

  // COR-1547 (D1): a caller that cancels while the error processors handle the validation failure
  // ends the run as cancelled, as on plain: no retry, and no validation error for the cancelled run.
  it('ends a run cancelled while error processors handle a validation failure as an abort', async () => {
    const controller = new AbortController();
    const { chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      errorProcessors: [
        {
          id: 'cancel-while-handling',
          processAPIError: () => {
            controller.abort();
          },
        },
      ],
      abortSignal: controller.signal,
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema: z.object({ name: z.string().min(3) }) },
      collectChunks: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: '{"name":"Jo"}' });
      },
    });

    expect(requests).toHaveLength(1);
    expect(chunks.map(chunk => chunk.type)).toContain('abort');
    expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
  });

  // COR-1547 (D1): a caller that cancels while the answer is still being validated (a slow async
  // refinement) ends the run as cancelled, with no error processors configured too: the run must not
  // report a validation failure the caller no longer waits for.
  it('ends a run cancelled while its answer is validated as an abort', async () => {
    const controller = new AbortController();
    const schema = z.object({ name: z.string() }).refine(async () => {
      controller.abort();
      return false;
    }, 'Name rejected');

    const { chunks, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      errorProcessors: [],
      abortSignal: controller.signal,
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      collectChunks: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: '{"name":"Jo"}' });
      },
    });

    const types = chunks.map(chunk => chunk.type);
    expect(requests).toHaveLength(1);
    expect(types.slice(-2)).toEqual(['abort', 'finish']);
    expect(types).not.toContain('error');
    expect(types).not.toContain('object-result');
  });

  // COR-1547 (D1): an error processor that asks for a retry gets one, as on plain, and the retried
  // answer becomes the object.
  it('retries the model when an error processor asks for it after a validation failure', async () => {
    const schema = z.object({ name: z.string().min(3) });
    const seen: string[] = [];

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      errorProcessors: [
        {
          id: 'retry-invalid-structured-output',
          processAPIError: ({ error, retryCount }) => {
            seen.push((error as Error).message);
            return retryCount === 0 ? { retry: true } : undefined;
          },
        },
      ],
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: '{"name":"Jo"}' });
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: '{"name":"Joanna"}' });
      },
    });

    expect(await output.object).toEqual({ name: 'Joanna' });
    expect(requests).toHaveLength(2);
    expect(seen).toEqual([expect.stringContaining('Structured output validation failed')]);
  });

  it('successfully parses valid structured output from streaming response', async () => {
    const schema = z.object({
      title: z.string(),
      description: z.string(),
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      prompt: 'Generate a product description.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      fixtures: llm => {
        // Model returns valid JSON
        llm.on({ endpoint: 'chat' }, { content: '{"title":"Product","description":"Great product"}' });
      },
    });

    // Should successfully parse the JSON
    const object = await (output as unknown as { object: Promise<unknown> }).object;
    expect(object).toEqual({
      title: 'Product',
      description: 'Great product',
    });
  });

  it('provides nested field path in validation error', async () => {
    const schema = z.object({
      user: z.object({
        profile: z.object({
          age: z.number().min(18),
        }),
      }),
    });

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      prompt: 'Extract nested user data.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      collectChunks: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: '{"user":{"profile":{"age":15}}}' });
      },
    });

    const errorChunk = chunks?.find(c => c?.type === 'error');
    expect(errorChunk).toBeDefined();

    const errorMessage = (errorChunk?.payload?.error as Error)?.message || '';
    // Should include the nested path
    expect(errorMessage).toContain('user');
    expect(errorMessage).toContain('profile');
    expect(errorMessage).toContain('age');
  });
});
