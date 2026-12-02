/**
 * COR-1547: the durable and evented engines publish `object` and `object-result` on the run stream
 * themselves, built where the answer text is produced. Before, only a reader holding the schema
 * rebuilt the object from text after `step-finish`, and any other reader of the run stream (another
 * process, a client tailing the run) got no object at all.
 *
 * These tests read the run stream the way such a reader does: a plain subscription to the run's
 * topic, with no schema.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import type { OutputProcessor } from '../../../processors';
import { BatchPartsProcessor } from '../../../processors/processors/batch-parts';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentStreamEvent } from '../../streams/types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';

/** A model that answers with `text`, split into `parts` deltas so partial objects stream. */
function answerModel(text: string, parts = 3) {
  const size = Math.ceil(text.length / parts);
  const deltas = Array.from({ length: parts }, (_, i) => text.slice(i * size, (i + 1) * size)).filter(Boolean);
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'id-0', modelId: 'mock-model-id', timestamp: new Date(0) },
        { type: 'text-start', id: 'text-1' },
        ...deltas.map(delta => ({ type: 'text-delta' as const, id: 'text-1', delta })),
        { type: 'text-end', id: 'text-1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
  }) as unknown as LanguageModelV2;
}

/** Collects the run stream's chunk events as a reader in another process receives them. */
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

type Engine = 'durable' | 'evented';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** Runs one turn on `engine` with a shared pubsub, tailing the run stream from before the start. */
async function runTurn(
  engine: Engine,
  {
    model,
    structuredOutput,
    outputProcessors,
  }: {
    model: LanguageModelV2;
    structuredOutput: Record<string, unknown>;
    outputProcessors?: OutputProcessor[];
  },
) {
  const pubsub = new EventEmitterPubSub();
  const agent = new Agent({
    id: `so-producer-${engine}`,
    name: 'Structured Output Producer Agent',
    instructions: 'Answer with the structured shape.',
    model,
    ...(outputProcessors ? { outputProcessors } : {}),
  });
  const wrapper = engine === 'durable' ? createDurableAgent({ agent, pubsub }) : createEventedAgent({ agent, pubsub });
  const mastra = new Mastra({ agents: { [agent.id]: wrapper }, storage: new InMemoryStore(), pubsub, logger: false });
  cleanup.push(() => mastra.shutdown());

  const runId = `so-producer-run-${engine}-${Math.random().toString(36).slice(2)}`;
  const tail = await tailRunStream(pubsub, runId);
  const result = await wrapper.stream('go', { runId, structuredOutput: structuredOutput as any });
  const full = await result.output.getFullOutput().catch(error => ({ object: undefined, error }));
  result.cleanup();
  return { tail, full };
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
    expect(results[0]!.objectResultRaw).toEqual({ value: answer });
    expect(tail.ofType('object').length).toBeGreaterThan(0);

    // Published before the step-finish the loop predicate publishes, as plain orders them.
    const types = tail.types();
    expect(types.indexOf('object-result')).toBeLessThan(types.indexOf('step-finish'));
    // The text it was built from is marked, so the reader that holds the schema does not build it again.
    expect(tail.ofType('text-delta').every(event => event.structuredOutputBuilt === true)).toBe(true);
  });

  it('marks a validation failure so a reader drops the failed step', async () => {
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
});

/**
 * Two Mastra instances share storage and a pubsub. A starts the run and reads its stream, so it holds
 * the caller's live Zod schema; B holds only the persisted JSON schema. A stops taking steps during
 * the first model step, so B runs the answer step and builds the object without the transform.
 */
describe('structured output built on a worker in another process', () => {
  it("returns the caller's transformed value, and the plain value to readers without the schema", async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    let release!: () => void;
    let entered!: () => void;
    const firstModelCall = new Promise<void>(resolve => (entered = resolve));
    const hold = new Promise<void>(resolve => (release = resolve));
    const when = '2026-12-03T10:00:00.000Z';
    let calls = 0;
    const model = new MockLanguageModelV2({
      doStream: async () => {
        calls++;
        if (calls === 1) {
          entered();
          await hold;
        }
        const parts: LanguageModelV2StreamPart[] =
          calls === 1
            ? [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' }]
            : [
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: JSON.stringify({ when }) },
                { type: 'text-end', id: 't' },
              ];
        return {
          stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: `r-${calls}`, modelId: 'mock', timestamp: new Date(0) },
            ...parts,
            {
              type: 'finish',
              finishReason: calls === 1 ? 'tool-calls' : 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    }) as unknown as LanguageModelV2;

    const instance = () => {
      const agent = new Agent({
        id: 'so-split-agent',
        name: 'Split Structured Output Agent',
        instructions: 'Look up the time, then answer.',
        model,
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the time.',
            inputSchema: z.object({}),
            execute: async () => ({ when }),
          }),
        },
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({ agents: { 'so-split-agent': agent }, storage, pubsub, logger: false });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance();
    await a.startWorkers();
    await instance().startWorkers();

    const runId = 'so-split-run';
    const tail = await tailRunStream(pubsub, runId);
    const output = await a.getAgent('so-split-agent').stream('What time is it?', {
      runId,
      maxSteps: 3,
      structuredOutput: { schema: z.object({ when: z.string().transform(value => new Date(value)) }) },
    });
    const done = output.getFullOutput();

    await firstModelCall;
    // A stops consuming workflow events before its model step dispatches the next steps.
    const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
    const stopped = a.stopWorkers({ drainTimeout: 10_000 });
    await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
    release();
    await stopped;
    const full = await done;

    // The caller's reader validated the raw value with its live schema: the transform ran there.
    expect(full.object).toEqual({ when: new Date(when) });
    expect((full.object as { when: unknown }).when).toBeInstanceOf(Date);

    // B built the object with the persisted schema; a reader without the schema gets that value.
    const results = tail.ofType('object-result');
    expect(results).toHaveLength(1);
    expect(results[0]!.data.object).toEqual({ when });
    expect(results[0]!.objectResultRaw).toEqual({ value: { when } });
  }, 30_000);
});
