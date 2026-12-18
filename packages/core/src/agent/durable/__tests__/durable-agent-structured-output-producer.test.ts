/**
 * COR-1547: the durable and evented engines publish `object` and `object-result` on the run stream
 * themselves, built where the answer text is produced. Before, only a reader holding the schema
 * rebuilt the object from text after `step-finish`, and any other reader of the run stream (another
 * process, a client tailing the run) got no object at all.
 *
 * Every test runs on a pubsub that delivers each event as JSON, as a pubsub that reaches other
 * processes does: a value that only survives by reference (a `Date`, a chunk mark) is lost on it.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import type { OutputProcessor, Processor } from '../../../processors';
import { BatchPartsProcessor } from '../../../processors/processors/batch-parts';
import { InMemoryStore } from '../../../storage/mock';
import type { ChunkType } from '../../../stream/types';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentExecutionOptions } from '../../agent.types';
import type { AgentStreamEvent } from '../../streams/types';
import type { PublicStructuredOutputOptions } from '../../types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes, DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';

/** Delivers every event as a JSON copy, as a pubsub that reaches other processes does. */
class JsonEventEmitterPubSub extends EventEmitterPubSub {
  /** Publishes a JSON round trip of `event`, so no subscriber shares an object with the publisher. */
  override publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

/** The parts of a model stream that answers with `text`, split into `parts` deltas. */
function answerParts(text: string, parts = 3): LanguageModelV2StreamPart[] {
  const size = Math.ceil(text.length / parts);
  const deltas = Array.from({ length: parts }, (_, i) => text.slice(i * size, (i + 1) * size)).filter(Boolean);
  return [
    { type: 'text-start', id: 'text-1' },
    ...deltas.map(delta => ({ type: 'text-delta' as const, id: 'text-1', delta })),
    { type: 'text-end', id: 'text-1' },
  ];
}

/** Wraps model-stream parts with the stream's start, metadata and finish. */
function modelStream(parts: LanguageModelV2StreamPart[], finishReason: 'stop' | 'tool-calls' | 'length' = 'stop') {
  return {
    stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
      ...parts,
      { type: 'finish', finishReason, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
    ]),
    rawCall: { rawPrompt: null, rawSettings: {} },
  };
}

/** A model that answers with `text`, split into `parts` deltas so partial objects stream. */
function answerModel(text: string, parts = 3) {
  return new MockLanguageModelV2({ doStream: async () => modelStream(answerParts(text, parts)) }) as LanguageModelV2;
}

/** A model on an OpenAI provider, whose structured output answers omitted optional fields with `null`. */
function strictAnswerModel(text: string) {
  return new MockLanguageModelV2({
    provider: 'openai.chat',
    doStream: async () => modelStream(answerParts(text)),
  }) as LanguageModelV2;
}

/** Collects the run stream's chunk events as a plain subscriber of the run topic receives them. */
async function tailRunStream(pubsub: EventEmitterPubSub, runId: string) {
  const events: AgentStreamEvent<any>[] = [];
  await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
    const streamEvent = event as unknown as AgentStreamEvent<any>;
    if (streamEvent.type === AgentStreamEventTypes.CHUNK) events.push(streamEvent);
  });
  return {
    events,
    types: () => events.map(event => event.data?.type as string),
    ofType: (type: string) => events.filter(event => event.data?.type === type),
  };
}

/** Replaces `from` with `to` in every text delta it sees, as a redacting output processor does. */
function rewriteText(from: string, to: string): Processor {
  return {
    id: `rewrite-${from}`,
    processOutputStream: async ({ part }) =>
      part.type === 'text-delta'
        ? { ...part, payload: { ...part.payload, text: part.payload.text.replace(from, to) } }
        : part,
  };
}

type Engine = 'durable' | 'evented';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** Builds `agent` on `engine` and registers it on a Mastra instance that uses `pubsub`. */
function host(
  engine: Engine,
  agent: Agent,
  pubsub: EventEmitterPubSub,
  { storage = new InMemoryStore(), cache }: { storage?: InMemoryStore; cache?: InMemoryServerCache } = {},
) {
  const wrapper =
    engine === 'durable'
      ? createDurableAgent({ agent, pubsub, ...(cache ? { cache } : {}) })
      : createEventedAgent({ agent, pubsub, ...(cache ? { cache } : {}) });
  const mastra = new Mastra({
    agents: { [agent.id]: wrapper },
    storage,
    pubsub,
    logger: false,
    ...(cache ? { cache } : {}),
  });
  cleanup.push(() => mastra.shutdown());
  return wrapper;
}

/** Runs one turn on `engine` over a JSON pubsub, tailing the run stream from before the start. */
async function runTurn(
  engine: Engine,
  {
    model,
    structuredOutput,
    outputProcessors,
    inputProcessors,
    callOutputProcessors,
    prepareStep,
    abortSignal,
    cache,
    storage,
  }: {
    model: LanguageModelV2;
    structuredOutput: PublicStructuredOutputOptions<any>;
    outputProcessors?: OutputProcessor[];
    inputProcessors?: Processor[];
    /** Output processors passed with the call, which replace the agent's own. */
    callOutputProcessors?: OutputProcessor[];
    prepareStep?: AgentExecutionOptions<any>['prepareStep'];
    /** Cancels the run when aborted. */
    abortSignal?: AbortSignal;
    cache?: InMemoryServerCache;
    storage?: InMemoryStore;
  },
) {
  const pubsub = new JsonEventEmitterPubSub();
  const agent = new Agent({
    id: `so-producer-${engine}`,
    name: 'Structured Output Producer Agent',
    instructions: 'Answer with the structured shape.',
    model,
    ...(outputProcessors ? { outputProcessors } : {}),
    ...(inputProcessors ? { inputProcessors } : {}),
  });
  const wrapper = host(engine, agent, pubsub, { cache, storage });

  const runId = `so-producer-run-${engine}-${Math.random().toString(36).slice(2)}`;
  const tail = await tailRunStream(pubsub, runId);
  const result = await wrapper.stream('go', {
    runId,
    structuredOutput,
    ...(callOutputProcessors ? { outputProcessors: callOutputProcessors } : {}),
    ...(prepareStep ? { prepareStep } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  });
  const chunks: ChunkType<any>[] = [];
  for await (const chunk of result.output.fullStream) chunks.push(chunk);
  const full = await result.output
    .getFullOutput()
    .catch(error => ({ object: undefined, error, finishReason: 'error' }));
  // The caller's cleanup drops the run's replay log, so it waits until the test read what it needs.
  cleanup.push(async () => result.cleanup());
  return { tail, full, chunks, runId, pubsub, wrapper };
}

describe.each(['durable', 'evented'] as const)('structured output on the %s run stream', engine => {
  it('gives a reader without the schema the object before the step ends', async () => {
    const answer = { city: 'Paris', temperature: 20 };
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify(answer)),
      structuredOutput: { schema: z.object({ city: z.string(), temperature: z.number() }) },
    });

    expect(full.object).toEqual(answer);

    const results = tail.ofType('object-result');
    expect(results).toHaveLength(1);
    expect(results[0]!.data.object).toEqual(answer);
    // The raw value travels with it, for a reader that validates with its own schema.
    expect(results[0]!.objectResultRaw).toEqual({ value: answer, nullToUndefined: false });
    expect(tail.ofType('object').length).toBeGreaterThan(0);

    // Published before the step-finish the loop predicate publishes, as plain orders them.
    const types = tail.types();
    expect(types.indexOf('object-result')).toBeLessThan(types.indexOf('step-finish'));
    // The text it was built from is marked, so a reader that holds the schema does not build it again.
    expect(tail.ofType('text-delta').every(event => event.structuredOutputBuilt === true)).toBe(true);
  });

  it('publishes a validation failure as a marked error before the failed step ends', async () => {
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Paris' })),
      structuredOutput: { schema: z.object({ city: z.string(), temperature: z.number() }) },
    });

    expect(full.object).toBeUndefined();
    const errors = tail.ofType('error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.structuredOutputError).toBe(true);
    expect(errors[0]!.data.payload.error.message).toContain('Structured output validation failed');
    const stepFinishes = tail.ofType('step-finish');
    expect(stepFinishes.at(-1)!.data.payload.stepResult.reason).toBe('error');
    expect(tail.types().indexOf('error')).toBeLessThan(tail.types().lastIndexOf('step-finish'));
    expect(tail.ofType('object-result')).toEqual([]);
  });

  // An output processor that batches text holds the whole answer until the model stream ends. The
  // step releases it then, and the released text must still feed the object it publishes.
  it('builds the object from answer text an output processor held until the stream ended', async () => {
    const answer = { city: 'Paris', forecast: 'sunny with a light breeze in the afternoon' };
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify(answer), 6),
      structuredOutput: { schema: z.object({ city: z.string(), forecast: z.string() }) },
      outputProcessors: [new BatchPartsProcessor({ batchSize: 10_000, emitOnNonText: false })],
    });

    expect(full.object).toEqual(answer);
    const results = tail.ofType('object-result');
    expect(results).toHaveLength(1);
    expect(results[0]!.data.object).toEqual(answer);
  });

  // A reader of the run topic treats an object-result as the final structured result and may forward
  // it at once, so a tripwire after it cannot take it back. The step therefore publishes the result
  // only once processOutputStep accepted the answer: a blocked answer reaches this reader as the
  // step-finish with the tripwire alone. Plain still emits it to its caller (COR-1709).
  it('gives a reader without the schema no object for an answer processOutputStep blocks', async () => {
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Lyon' })),
      structuredOutput: { schema: z.object({ city: z.string() }) },
      outputProcessors: [
        {
          id: 'block-answer',
          processOutputStep: async ({ abort }) => {
            abort('Answer rejected');
          },
        },
      ],
    });

    expect(full.finishReason).toBe('tripwire');
    expect(full.object).toBeUndefined();
    expect(tail.ofType('object-result')).toEqual([]);
    const stepFinish = tail.ofType('step-finish').at(-1)!.data.payload;
    expect(stepFinish.stepResult.reason).toBe('tripwire');
    expect(stepFinish.output.steps.at(-1).tripwire.reason).toBe('Answer rejected');
  });

  // The producer and the caller's reader both validate the answer with the live schema. A schema
  // step that mutates its input must run once on the reader's side, on the value as parsed.
  it('applies a mutating preprocess once in the reader across a serializing pubsub', async () => {
    const exclaim = z.preprocess(
      value => {
        const record = value as { city: string };
        record.city += '!';
        return record;
      },
      z.object({ city: z.string() }),
    );
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Paris' })),
      structuredOutput: { schema: exclaim },
    });

    expect(full.object).toEqual({ city: 'Paris!' });
    expect(tail.ofType('object-result')[0]!.objectResultRaw).toEqual({
      value: { city: 'Paris' },
      nullToUndefined: false,
    });
  });

  // The final result waits for processOutputStep. A caller that cancels while a processor judges
  // the answer must not see that result published after the cancellation.
  it('publishes no final object when the run is cancelled during processOutputStep', async () => {
    const controller = new AbortController();
    const { tail, chunks } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Paris' })),
      structuredOutput: { schema: z.object({ city: z.string() }) },
      abortSignal: controller.signal,
      outputProcessors: [
        {
          id: 'cancel-while-judging',
          processOutputStep: async ({ messageList }) => {
            controller.abort();
            return messageList;
          },
        },
      ],
    });

    expect(tail.ofType('object-result')).toEqual([]);
    expect(chunks.filter(chunk => chunk.type === 'object-result')).toEqual([]);
    expect(chunks.map(chunk => chunk.type)).toContain('abort');
  });

  // A processToolResult tripwire on a provider-executed result stops the step before an answer
  // exists. Readers of the run topic get that rejection, not a validation error for the narration.
  it('gives a reader without the schema the tool-result tripwire, not a validation error', async () => {
    const { tail } = await runTurn(engine, {
      model: new MockLanguageModelV2({
        doStream: async () =>
          modelStream([
            ...answerParts('Checking inventory...', 1),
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
          ]),
      }) as LanguageModelV2,
      structuredOutput: { schema: z.object({ count: z.number() }) },
      outputProcessors: [
        {
          id: 'reject-tool-result',
          processToolResult: async ({ abort }) => {
            abort('Tool result rejected');
          },
        },
      ],
    });

    expect(tail.ofType('tripwire').map(event => event.data.payload.reason)).toEqual(['Tool result rejected']);
    expect(tail.ofType('error')).toEqual([]);
    expect(tail.ofType('object-result')).toEqual([]);
  });

  // Data a processor writes while it judges the answer goes out as it is written; the accepted
  // answer's object-result follows it, still before the step-finish. Plain emits the result first,
  // because it does not hold it for processOutputStep (COR-1709).
  it('publishes the accepted object after data processOutputStep wrote, before step-finish', async () => {
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Paris' })),
      structuredOutput: { schema: z.object({ city: z.string() }) },
      outputProcessors: [
        {
          id: 'review-answer',
          processOutputStep: async ({ writer, messageList }) => {
            await writer?.custom({ type: 'data-review', data: { verdict: 'accepted' } });
            return messageList;
          },
        },
      ],
    });

    expect(full.object).toEqual({ city: 'Paris' });
    const types = tail.types();
    expect(types.filter(type => ['data-review', 'object-result', 'step-finish'].includes(type))).toEqual([
      'data-review',
      'object-result',
      'step-finish',
    ]);
  });

  // The object must match what readers were shown: a processor that redacts text redacts the object too.
  it('gives a reader without the schema the object built from the processed text', async () => {
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Paris' }), 1),
      structuredOutput: { schema: z.object({ city: z.string() }) },
      outputProcessors: [rewriteText('Paris', 'Lyon')],
    });

    expect(full.object).toEqual({ city: 'Lyon' });
    expect(tail.ofType('object-result').map(event => event.data.object)).toEqual([{ city: 'Lyon' }]);
  });

  // The process that prepared the run holds the call's own output processors and runs them on the
  // step, so it still builds the object itself, from the processed text. Only a worker without them
  // leaves the build to the reader.
  it('builds the object where the call-time output processors run', async () => {
    const { tail, full, chunks } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ city: 'Paris' }), 1),
      structuredOutput: { schema: z.object({ city: z.string() }) },
      callOutputProcessors: [rewriteText('Paris', 'Lyon')],
    });

    expect(full.object).toEqual({ city: 'Lyon' });
    expect(chunks.filter(chunk => chunk.type === 'object-result')).toHaveLength(1);
    expect(tail.ofType('object-result').map(event => event.data.object)).toEqual([{ city: 'Lyon' }]);
    expect(tail.ofType('text-delta').every(event => event.structuredOutputBuilt === true)).toBe(true);
  });

  // The starting process holds the caller's live schema, so it validates with the transform. The
  // pubsub turns a Date into a string, so the caller's Date comes from its reader validating `raw`.
  it("returns the caller's transformed value across a serializing pubsub", async () => {
    const when = '2026-12-03T10:00:00.000Z';
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ when })),
      structuredOutput: { schema: z.object({ when: z.string().transform(value => new Date(value)) }) },
    });

    expect((full.object as { when: unknown }).when).toBeInstanceOf(Date);
    expect(full.object).toEqual({ when: new Date(when) });
    // What crossed the pubsub: the producer's transformed value, as JSON, and the raw value.
    expect(tail.ofType('object-result').map(event => event.data.object)).toEqual([{ when }]);
    expect(tail.ofType('object-result')[0]!.objectResultRaw).toEqual({ value: { when }, nullToUndefined: false });
  });

  // A per-step schema from an input processor is not what the run-level schema says. Plain
  // validates such a step with the per-step schema, and so does the producer, which has it live
  // (COR-1760): otherwise a truncated tool call in the step would go unvalidated and run.
  it('validates a step with the schema an input processor set for it', async () => {
    const answer = { name: 'Ada', age: 36 };
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify(answer)),
      structuredOutput: { schema: z.object({ name: z.string(), age: z.string() }) },
      inputProcessors: [
        {
          id: 'per-step-schema',
          processInputStep: async ({ structuredOutput }) => ({
            structuredOutput: { ...structuredOutput, schema: z.object({ name: z.string(), age: z.number() }) },
          }),
        },
      ],
    });

    // The step's schema accepts the answer, so the producer builds it and fails nothing.
    expect(tail.ofType('object-result').map(event => event.data.object)).toEqual([answer]);
    expect(tail.ofType('error')).toEqual([]);
    expect(tail.ofType('step-finish').at(-1)!.data.payload.stepResult.reason).toBe('stop');
    // The reader has only the run-level schema, so it keeps the producer's object instead of
    // validating the raw value with a schema plain never applies to this step.
    expect(tail.ofType('object-result')[0]!.objectResultRaw).toBeUndefined();
    expect(full.object).toEqual(answer);
  });

  it('returns the object shaped by the schema prepareStep set for the step', async () => {
    const { full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ name: 'Jo', title: 'Dune' })),
      structuredOutput: { schema: z.object({ name: z.string() }) },
      prepareStep: async () => ({ structuredOutput: { schema: z.object({ title: z.string() }) } }),
    });

    expect(full.object).toEqual({ title: 'Dune' });
  });

  // A step that keeps the caller's own schema has no schema of its own: the caller's reader holds
  // it, so it validates the raw value again and returns its transformed value across the pubsub.
  it("returns the caller's transformed value when prepareStep keeps the caller's schema", async () => {
    const when = '2026-12-03T10:00:00.000Z';
    const schema = z.object({ when: z.string().transform(value => new Date(value)) });
    const { tail, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify({ when })),
      structuredOutput: { schema },
      prepareStep: async () => ({ structuredOutput: { schema } }),
    });

    expect(full.object).toEqual({ when: new Date(when) });
    expect(tail.ofType('object-result')[0]!.objectResultRaw).toEqual({ value: { when }, nullToUndefined: false });
  });

  // A reader in another process that has neither the run's live schema nor its stored workflow
  // input (its own storage) reads the run back through the stream adapter, from the shared replay log.
  it('gives a reader in another process without the schema the object when it observes the run', async () => {
    const answer = { city: 'Paris', temperature: 20 };
    const cache = new InMemoryServerCache();
    const { runId, pubsub, full } = await runTurn(engine, {
      model: answerModel(JSON.stringify(answer)),
      structuredOutput: { schema: z.object({ city: z.string(), temperature: z.number() }) },
      cache,
    });
    expect(full.object).toEqual(answer);

    const observer = host(
      engine,
      new Agent({
        id: `so-producer-${engine}`,
        name: 'Structured Output Observer Agent',
        instructions: 'Observe.',
        model: answerModel('unused'),
      }),
      pubsub,
      { cache },
    );
    const observed = await observer.observe(runId, { offset: 0 });
    const observedOutput = await observed.output.getFullOutput();
    observed.detach();

    expect(observedOutput.error).toBeUndefined();
    expect(observedOutput.object).toEqual(answer);
  });

  // Earlier versions decided once per run whether the model answers omitted optional fields with null,
  // saved that flag with the run's structured output config, and logged steps and answers without a
  // decision of their own. A reader in another process replays such a run with the saved flag.
  it("validates the nulls of an answer an earlier version logged with the run's saved flag", async () => {
    const cache = new InMemoryServerCache();
    const storage = new InMemoryStore();
    const { runId, pubsub, full } = await runTurn(engine, {
      model: strictAnswerModel(JSON.stringify({ city: 'Paris', note: null })),
      structuredOutput: { schema: z.object({ city: z.string(), note: z.string().optional() }) },
      cache,
      storage,
    });
    expect(full.object).toEqual({ city: 'Paris' });

    const log = (await cache.listFromTo(`pubsub:${AGENT_STREAM_TOPIC(runId)}`, 0)) as AgentStreamEvent<any>[];
    const decided = log.filter(
      event =>
        event.structuredOutputNullToUndefined !== undefined || event.objectResultRaw?.nullToUndefined !== undefined,
    );
    expect(decided.length).toBeGreaterThan(1);
    for (const event of decided) {
      delete event.structuredOutputNullToUndefined;
      delete event.objectResultRaw?.nullToUndefined;
    }
    const workflows = (await storage.getStore('workflows'))!;
    let savedFlag = false;
    for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
      const run = await workflows.getWorkflowRunById({ runId, workflowName });
      const snapshot = run && (typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot);
      if (snapshot?.context?.input?.__workflowKind !== 'durable-agent') continue;
      snapshot.context.input.options.structuredOutput.nullToUndefined = true;
      await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot });
      savedFlag = true;
    }
    expect(savedFlag).toBe(true);

    const observer = host(
      engine,
      new Agent({
        id: `so-producer-${engine}`,
        name: 'Structured Output Observer Agent',
        instructions: 'Observe.',
        model: answerModel('unused'),
      }),
      pubsub,
      { cache, storage },
    );
    const observed = await observer.observe(runId, { offset: 0 });
    const observedOutput = await observed.output.getFullOutput();
    observed.detach();

    expect(observedOutput.error).toBeUndefined();
    expect(observedOutput.object).toEqual({ city: 'Paris' });
  });

  // The caller's reader holds the live schema, so it replaces the logged object-result with the one
  // it validated. The replacement keeps the logged entry's index, so a client that reconnects right
  // after it resumes past it instead of receiving the result again.
  it('lets a reader with the schema resume right after the object-result it validated again', async () => {
    const answer = { city: 'Paris', temperature: 20 };
    const { runId, chunks, wrapper } = await runTurn(engine, {
      model: answerModel(JSON.stringify(answer)),
      structuredOutput: { schema: z.object({ city: z.string(), temperature: z.number() }) },
      cache: new InMemoryServerCache(),
    });

    const result = chunks.find(chunk => chunk.type === 'object-result');
    expect(result?.index).toEqual(expect.any(Number));

    const resumed = await wrapper.observe(runId, { offset: result!.index! + 1 });
    const resumedChunks: ChunkType<any>[] = [];
    for await (const chunk of resumed.output.fullStream) resumedChunks.push(chunk);
    resumed.detach();

    expect(resumedChunks.map(chunk => chunk.type)).not.toContain('object-result');
    expect(resumedChunks.map(chunk => chunk.type)).toContain('finish');
    expect(resumedChunks.every(chunk => chunk.index === undefined || chunk.index > result!.index!)).toBe(true);
  });

  // A truncated answer under `fallback` reaches the reader as the producer's fallback with no parsed
  // value. The reader puts its own fallback value in its place, which must keep the logged index too.
  it('lets a reader resume right after the fallback it put in place of a truncated answer', async () => {
    const fallbackValue = { city: 'unknown' };
    const { runId, chunks, wrapper } = await runTurn(engine, {
      model: new MockLanguageModelV2({
        doStream: async () => modelStream(answerParts('{"city":"Par', 1), 'length'),
      }) as LanguageModelV2,
      structuredOutput: { schema: z.object({ city: z.string() }), errorStrategy: 'fallback', fallbackValue },
      cache: new InMemoryServerCache(),
    });

    const result = chunks.find(chunk => chunk.type === 'object-result') as
      | Extract<ChunkType<any>, { type: 'object-result' }>
      | undefined;
    expect(result?.object).toEqual(fallbackValue);
    expect(result?.metadata).toEqual({ fallback: true });
    expect(result?.index).toEqual(expect.any(Number));

    const resumed = await wrapper.observe(runId, { offset: result!.index! + 1 });
    const resumedChunks: ChunkType<any>[] = [];
    for await (const chunk of resumed.output.fullStream) resumedChunks.push(chunk);
    resumed.detach();

    expect(resumedChunks.map(chunk => chunk.type)).not.toContain('object-result');
    expect(resumedChunks.map(chunk => chunk.type)).toContain('finish');
  });
});

/**
 * Two Mastra instances share storage and a JSON pubsub. A starts the run and reads its stream, so it
 * holds the call's live options. A stops taking steps during the first model step, so B, which holds
 * only what the run persisted, runs the answer step.
 */
async function runOnTwoInstances({
  answer,
  structuredOutput,
  outputProcessors,
}: {
  answer: string;
  structuredOutput: PublicStructuredOutputOptions<any>;
  outputProcessors?: OutputProcessor[];
}) {
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  // One run log for both instances: each in-memory cache would number the log on its own (COR-1630).
  const cache = new InMemoryServerCache();
  let release!: () => void;
  let entered!: () => void;
  const firstModelCall = new Promise<void>(resolve => (entered = resolve));
  const hold = new Promise<void>(resolve => (release = resolve));
  // Which instance served each model call.
  const modelCalls: string[] = [];

  /** Builds an instance whose model records that `name` served the call. */
  const instance = (name: string) => {
    const model = new MockLanguageModelV2({
      doStream: async () => {
        modelCalls.push(name);
        if (modelCalls.length === 1) {
          entered();
          await hold;
          return modelStream(
            [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' }],
            'tool-calls',
          );
        }
        return modelStream(answerParts(answer, 1));
      },
    }) as LanguageModelV2;
    const agent = new Agent({
      id: 'so-split-agent',
      name: 'Split Structured Output Agent',
      instructions: 'Look it up, then answer.',
      model,
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look it up.',
          inputSchema: z.object({}),
          execute: async () => ({ found: true }),
        }),
      },
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({ agents: { 'so-split-agent': agent }, storage, pubsub, cache, logger: false });
    cleanup.push(() => mastra.shutdown());
    return mastra;
  };
  const a = instance('A');
  await a.startWorkers();
  await instance('B').startWorkers();

  const runId = `so-split-run-${Math.random().toString(36).slice(2)}`;
  const tail = await tailRunStream(pubsub, runId);
  const output = await a.getAgent('so-split-agent').stream('Answer.', {
    runId,
    maxSteps: 3,
    structuredOutput,
    ...(outputProcessors ? { outputProcessors } : {}),
  });
  const chunks: ChunkType<any>[] = [];
  const read = (async () => {
    for await (const chunk of output.fullStream) chunks.push(chunk);
  })();

  await firstModelCall;
  // A stops consuming workflow events before its model step dispatches the next steps.
  const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
  const stopped = a.stopWorkers({ drainTimeout: 10_000 });
  try {
    await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
  } finally {
    // Released even when the hand-off check fails, so the held model call does not stall teardown.
    release();
  }
  await stopped;
  await read;
  const full = await output.getFullOutput();
  return { full, chunks, tail, modelCalls };
}

describe('structured output built on a worker in another process', () => {
  it("returns the caller's transformed value, and the plain value to readers without the schema", async () => {
    const when = '2026-12-03T10:00:00.000Z';
    const { full, chunks, tail, modelCalls } = await runOnTwoInstances({
      answer: JSON.stringify({ when }),
      structuredOutput: { schema: z.object({ when: z.string().transform(value => new Date(value)) }) },
    });

    // B served the answer.
    expect(modelCalls).toEqual(['A', 'B']);
    // B flagged the text it built from, so the caller's reader built no second object from it.
    expect(chunks.filter(chunk => chunk.type === 'object-result')).toHaveLength(1);
    // The caller's reader validated the raw value with its live schema: the transform ran there.
    expect((full.object as { when: unknown }).when).toBeInstanceOf(Date);
    expect(full.object).toEqual({ when: new Date(when) });
    // B built the object with the persisted schema; a reader without the schema gets that value.
    const results = tail.ofType('object-result');
    expect(results).toHaveLength(1);
    expect(results[0]!.data.object).toEqual({ when });
    expect(results[0]!.objectResultRaw).toEqual({ value: { when }, nullToUndefined: false });
  }, 30_000);

  // Call-time outputProcessors are not serialized, so B cannot run them; the caller's reader does. B
  // therefore builds nothing, and the reader builds the one object from the text its processors rewrote.
  it('builds one object from the text the call-time output processors rewrote', async () => {
    const { full, chunks, tail, modelCalls } = await runOnTwoInstances({
      answer: JSON.stringify({ city: 'Paris' }),
      structuredOutput: { schema: z.object({ city: z.string() }) },
      outputProcessors: [rewriteText('Paris', 'Lyon')],
    });

    expect(modelCalls).toEqual(['A', 'B']);
    const results = chunks.filter(chunk => chunk.type === 'object-result');
    expect(results).toHaveLength(1);
    expect((results[0] as Extract<ChunkType<any>, { type: 'object-result' }>).object).toEqual({ city: 'Lyon' });
    const text = chunks
      .filter(chunk => chunk.type === 'text-delta')
      .map(chunk => (chunk as Extract<ChunkType<any>, { type: 'text-delta' }>).payload.text)
      .join('');
    expect(text).toBe(JSON.stringify({ city: 'Lyon' }));
    expect(full.object).toEqual(JSON.parse(text));
    // B left the text unbuilt, so the reader's processors could still rewrite it.
    expect(tail.ofType('object-result')).toEqual([]);
    expect(tail.ofType('text-delta').some(event => event.structuredOutputBuilt)).toBe(false);
  }, 30_000);

  // The run starts on A without call-time output processors and parks on an approval. B resumes it
  // cold, passing its own output processor. The run's persisted options still say "no call-time
  // processors", so only the resumed segment can tell A, which runs the answer step, that B's reader
  // rewrites the text. A then builds nothing, and B's reader builds the one object from its text.
  it('builds one object from the text processors passed with a cold resume rewrote', async () => {
    const storage = new InMemoryStore();
    const pubsub = new JsonEventEmitterPubSub();
    const cache = new InMemoryServerCache();
    const modelCalls: string[] = [];

    /** Builds an instance whose model records that `name` served the call. */
    const instance = (name: string) => {
      const model = new MockLanguageModelV2({
        doStream: async () => {
          modelCalls.push(name);
          return modelCalls.length === 1
            ? modelStream([{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' }], 'tool-calls')
            : modelStream(answerParts(JSON.stringify({ city: 'Paris' }), 1));
        },
      }) as LanguageModelV2;
      const agent = new Agent({
        id: 'so-resume-agent',
        name: 'Resumed Structured Output Agent',
        instructions: 'Look it up, then answer.',
        model,
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look it up.',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => ({ found: true }),
          }),
        },
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { 'so-resume-agent': agent },
        storage,
        pubsub,
        cache,
        logger: false,
        // B only resumes the run; it takes no workflow steps.
        ...(name === 'B' ? { workers: false as const } : {}),
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    // Only A takes steps, so the answer step after B's resume runs on A.
    const a = instance('A');
    await a.startWorkers();
    const b = instance('B');

    const structuredOutput = { schema: z.object({ city: z.string() }) };
    const runId = `so-resume-run-${Math.random().toString(36).slice(2)}`;
    const started = await a.getAgent('so-resume-agent').stream('Answer.', { runId, maxSteps: 3, structuredOutput });
    let toolCallId: string | undefined;
    for await (const chunk of started.fullStream) {
      if (chunk.type === 'tool-call-approval') {
        toolCallId = chunk.payload.toolCallId;
        break;
      }
    }
    expect(toolCallId).toBe('call-1');
    const workflows = (await storage.getStore('workflows'))!;
    await vi.waitFor(async () => {
      const run = await workflows.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
      expect((run?.snapshot as { status?: string } | undefined)?.status).toBe('suspended');
    });

    const tail = await tailRunStream(pubsub, runId);
    const resumed = await b.getAgent('so-resume-agent').approveToolCall({
      runId,
      toolCallId: toolCallId!,
      structuredOutput,
      outputProcessors: [rewriteText('Paris', 'Lyon')],
    });
    const chunks: ChunkType<any>[] = [];
    for await (const chunk of resumed.fullStream) chunks.push(chunk);
    const full = await resumed.getFullOutput();

    expect(modelCalls).toEqual(['A', 'A']);
    const results = chunks.filter(chunk => chunk.type === 'object-result');
    expect(results.map(chunk => (chunk as Extract<ChunkType<any>, { type: 'object-result' }>).object)).toEqual([
      { city: 'Lyon' },
    ]);
    expect(full.object).toEqual({ city: 'Lyon' });
    // A left the text unbuilt, so B's processors could still rewrite it.
    expect(tail.ofType('object-result')).toEqual([]);
  }, 30_000);
});
