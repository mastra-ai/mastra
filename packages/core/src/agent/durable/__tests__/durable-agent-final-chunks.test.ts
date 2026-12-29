/**
 * COR-1690 phase 2: every chunk an evented run publishes is final where it is produced, so a process
 * that reads the run stream without the run's processors (a follower, later a thread-stream writer)
 * sees what the caller sees.
 *
 * Two Mastra instances share storage, a server cache and a pubsub that delivers each event as JSON, as
 * a pubsub that reaches other processes does. A starts the run and reads its stream; it runs the run's
 * first steps and then stops taking steps, so B, which holds only what the run persisted, executes the
 * rest.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { BackgroundTaskManager } from '../../../background-tasks/manager';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { OutputProcessor } from '../../../processors';
import { FLUSH_HELD_PARTS_KEY, REPROCESS_PART_KEY } from '../../../processors/stream-reprocess';
import { MASTRA_SCOPES_KEY, RequestContext } from '../../../request-context';
import { WorkflowsInMemory } from '../../../storage/domains/workflows/inmemory';
import { InMemoryStore } from '../../../storage/mock';
import type { ChunkType } from '../../../stream/types';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { getRunAgentScopes } from '../../scopes';
import type { AgentStreamEvent } from '../../streams/types';
import type { AgentConfig } from '../../types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../constants';
import { deleteRunRegistryEntry, getRunRegistryEntry } from '../run-registry';
import { __setCompletionPublishTimeoutForTests } from '../workflows/shared/background-results';
import { BACKGROUND_RESULT_PROCESSOR_FAILURE, BACKGROUND_RESULT_STILL_PROCESSING } from '../workflows/steps/tool-call';

/** Delivers every event as a JSON copy, as a pubsub that reaches other processes does. */
class JsonEventEmitterPubSub extends EventEmitterPubSub {
  /** Publishes a JSON round trip of `event`, so no subscriber shares an object with the publisher. */
  override publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

/** Wraps model-stream parts with the stream's start, metadata and finish. */
function modelStream(parts: LanguageModelV2StreamPart[], finishReason: 'stop' | 'tool-calls' = 'stop') {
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

const text = (value: string): LanguageModelV2StreamPart[] => [
  { type: 'text-start', id: 'text-1' },
  { type: 'text-delta', id: 'text-1', delta: value },
  { type: 'text-end', id: 'text-1' },
];

/**
 * The model both instances share. The first call asks for `toolName`, waiting for `handover` when
 * given, so the test can stop A's workers before A dispatches the next steps; every later call answers.
 */
function scriptedModel(
  calls: string[],
  host: string,
  { toolName, answer, handover }: { toolName: string; answer: string; handover?: Handover },
) {
  return new MockLanguageModelV2({
    doStream: async () => {
      calls.push(host);
      if (calls.length === 1) {
        if (handover) {
          handover.entered();
          await handover.released;
        }
        return modelStream([{ type: 'tool-call', toolCallId: 'call-1', toolName, input: '{}' }], 'tool-calls');
      }
      return modelStream(text(answer));
    },
  }) as LanguageModelV2;
}

type Handover = { entered: () => void; started: Promise<void>; release: () => void; released: Promise<void> };

/** A gate the first model call opens and the test closes once A no longer takes steps. */
function handover(): Handover {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => (entered = resolve));
  const released = new Promise<void>(resolve => (release = resolve));
  return { entered, started, release, released };
}

/** Collects the run stream's chunk events as a plain subscriber of the run topic receives them. */
async function tailRunStream(pubsub: EventEmitterPubSub, runId: string) {
  const events: AgentStreamEvent<any>[] = [];
  await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
    const streamEvent = event as unknown as AgentStreamEvent<any>;
    if (
      streamEvent.type === AgentStreamEventTypes.CHUNK ||
      streamEvent.type === AgentStreamEventTypes.STEP_START ||
      streamEvent.type === AgentStreamEventTypes.ERROR ||
      streamEvent.type === AgentStreamEventTypes.SUSPENDED
    ) {
      events.push(streamEvent);
    }
  });
  return events;
}

/**
 * An output processor that counts, per instance, each chunk it sees, and replaces `from` with `to` in
 * text and tool results, as a redacting processor does.
 */
function rewriting(id: string, from: string, to: string, seen: Array<{ host: string; type: string }>, host: string) {
  return {
    id,
    // Data parts (signals a processor hook or the goal writes) reach only processors that opt in.
    processDataParts: true,
    processOutputStream: async ({ part }) => {
      // The goal's feedback signal is told apart from other signals by its attributes.
      const goal = part.type === 'data-signal' && JSON.stringify(part).includes('goal-judge');
      seen.push({ host, type: goal ? 'goal-signal' : part.type });
      if (part.type === 'text-delta') {
        return { ...part, payload: { ...part.payload, text: part.payload.text.replaceAll(from, to) } };
      }
      if (part.type === 'tool-result' || part.type === 'tool-error') {
        return JSON.parse(JSON.stringify(part).replaceAll(from, to));
      }
      return part;
    },
  } satisfies OutputProcessor;
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/**
 * Starts a run on A and reads it there. A runs until the test's gate opens (the first model call or
 * a tool call), then stops taking steps before it dispatches the next ones, as a deploy does, so B
 * executes every later step.
 * @param build - The agent's config on each instance; `storage` is shared, for memory, and `pubsub` and
 * `runId` let a tool wait for the run's events
 * @param streamOptions - Options of the call that starts the run on A
 * @param before - Runs on A's agent before the run starts (an objective to judge)
 * @param until - When given, the run is read until this holds instead of until its stream ends, for a
 * run that parks (its stream stays open on suspend)
 * @param backgroundTasks - Turns on background tasks in both instances
 */
async function runOnWorker(
  build: (
    host: string,
    gate: Handover,
    ctx: { storage: InMemoryStore; pubsub: JsonEventEmitterPubSub; runId: string; getMastra: () => Mastra },
  ) => Omit<AgentConfig<any, any, any, any>, 'id' | 'name' | 'instructions'>,
  streamOptions: Record<string, unknown> = {},
  {
    before,
    until,
    backgroundTasks,
  }: {
    before?: (agent: any) => Promise<void>;
    until?: (tail: AgentStreamEvent<any>[], chunks: ChunkType<any>[]) => boolean;
    backgroundTasks?: boolean;
  } = {},
) {
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  // One server cache for both, as a deployment shares one. Per-process caches number the run log
  // separately, so a reader drops a frame the other process numbered lower (the COR-1630
  // misconfiguration Mastra warns about at startup).
  const cache = new InMemoryServerCache();
  const gate = handover();
  const runId = `final-chunks-run-${Math.random().toString(36).slice(2)}`;
  const instance = (host: string) => {
    let self!: Mastra;
    const agent = new Agent({
      id: 'final-chunks-agent',
      name: 'Final Chunks Agent',
      instructions: 'Answer.',
      ...build(host, gate, { storage, pubsub, runId, getMastra: () => self }),
      durable: { executionEngine: 'evented' },
    });
    const mastra = (self = new Mastra({
      agents: { 'final-chunks-agent': agent },
      storage,
      pubsub,
      cache,
      logger: false,
      ...(backgroundTasks ? { backgroundTasks: { enabled: true } } : {}),
    }));
    cleanup.push(() => mastra.shutdown());
    return mastra;
  };
  const a = instance('A');
  await a.startWorkers();
  const b = instance('B');
  await b.startWorkers();
  const agentB = b.getAgent('final-chunks-agent');

  const tail = await tailRunStream(pubsub, runId);
  const agentA = a.getAgent('final-chunks-agent');
  await before?.(agentA);
  const output = await agentA.stream('Answer.', { runId, maxSteps: 3, ...streamOptions });
  const chunks: ChunkType<any>[] = [];
  const read = (async () => {
    for await (const chunk of output.fullStream) chunks.push(chunk);
  })();

  await gate.started;
  // A stops consuming workflow events before its model step dispatches the next steps.
  const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
  const stopped = a.stopWorkers({ drainTimeout: 10_000 });
  await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
  gate.release();
  await stopped;
  if (until) {
    await vi.waitFor(() => expect(until(tail, chunks)).toBe(true), { timeout: 15_000 });
    return { chunks, full: undefined, tail, agentA, agentB, runId };
  }
  await read;
  const full = await output.getFullOutput().catch(error => ({ error, text: undefined }));
  return { chunks, full, tail, agentA, agentB, runId };
}

const lookup = createTool({
  id: 'lookup',
  description: 'Look up the city.',
  inputSchema: z.object({}),
  execute: async () => ({ city: 'Paris' }),
});

/** The same tool, holding its call open at `gate`, so A runs the tool step before it hands over. */
const gatedLookup = (gate: Handover) =>
  createTool({
    id: 'lookup',
    description: 'Look up the city.',
    inputSchema: z.object({}),
    execute: async () => {
      gate.entered();
      await gate.released;
      return { city: 'Paris' };
    },
  });

const textOf = (chunks: ChunkType<any>[]) =>
  chunks
    .filter(chunk => chunk.type === 'text-delta')
    .map(chunk => (chunk as Extract<ChunkType<any>, { type: 'text-delta' }>).payload.text)
    .join('');

const toolResultOf = (chunks: ChunkType<any>[]) =>
  (chunks.find(chunk => chunk.type === 'tool-result') as Extract<ChunkType<any>, { type: 'tool-result' }> | undefined)
    ?.payload.result;

describe('a worker that cannot rebuild what the run needs', () => {
  // Review Q1, path 2: B's rebuild failed after the agent resolved, the error was swallowed, and with a
  // model list B ran the answer step on a real model with no output processors, unprocessed.
  it.each([
    { hasProcessor: true, label: 'fails the run instead of publishing unprocessed output' },
    { hasProcessor: false, label: 'runs the step as before when the agent has no output processors' },
  ])(
    '$label',
    async ({ hasProcessor }) => {
      let failedLookups = 0;
      const modelCalls: string[] = [];
      const seen: Array<{ host: string; type: string }> = [];
      // A runs the first model step and the tool step; B runs the answer step cold.
      const { chunks, full, tail } = await runOnWorker((host, gate) => ({
        // A fixed id, as configured fallback lists have, so B finds its own instance of the model.
        model: [
          { id: 'primary', model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'It is Paris.' }) },
        ],
        tools: { lookup: gatedLookup(gate) },
        // B's workspace store fails every lookup but those the tool build makes. The rebuild looks the
        // workspace up again after it resolved the agent's models, so it fails at that point, where the
        // step would otherwise go on with a live model and no processors. The check keys on Agent's
        // private convertTools: if it is renamed, the tool build fails first, before the model list
        // resolves, and the case without processors fails with "Could not find config for provider".
        // Each lookup also records itself in the request context, so the rebuild's memo never reuses
        // the tool build's successful lookup and the rebuild's own lookup is made.
        workspace: ({ requestContext }) => {
          requestContext.set('workspace-lookups', ((requestContext.get('workspace-lookups') as number) ?? 0) + 1);
          if (host === 'B' && !new Error().stack?.includes('convertTools')) {
            failedLookups++;
            throw new Error('workspace store unreachable');
          }
          return undefined;
        },
        ...(hasProcessor ? { outputProcessors: [rewriting('redact', 'Paris', '[city]', seen, host)] } : {}),
      }));
      expect(failedLookups).toBeGreaterThan(0);

      if (hasProcessor) {
        // The caller's stream ends with the failure.
        const errors = chunks.filter(chunk => chunk.type === 'error');
        expect(errors).toHaveLength(1);
        expect(JSON.stringify(errors[0])).toContain('Failed to rebuild processor pipeline');
        expect(tail.some(event => event.type === AgentStreamEventTypes.ERROR)).toBe(true);
        // B never called the model, so no unprocessed answer exists anywhere.
        expect(modelCalls).toEqual(['A']);
        expect(tail.filter(event => event.data?.type === 'text-delta')).toEqual([]);
        expect(textOf(chunks)).toBe('');
      } else {
        expect(full?.error).toBeUndefined();
        expect(modelCalls).toEqual(['A', 'B']);
        expect(textOf(chunks)).toBe('It is Paris.');
      }
    },
    30_000,
  );

  // The model step's failure check fired too when B's tool step had already filled the run's entry
  // with the processors and their states, which the model step goes on to use, so nothing was lost.
  it('runs the next step when an earlier step there already installed the processors', async () => {
    let failedLookups = 0;
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    // A runs the first model step; B runs the tool step, whose rebuild installs the processors, then
    // the answer step, whose own rebuild fails on the workspace lookup.
    const { chunks, full } = await runOnWorker((host, gate) => {
      // Only the model step's rebuild fails on B, after it resolved the models; the tool step's rebuild
      // looks the workspace up too, and must succeed so it installs the processors. B's tool step runs
      // the tool before the model step rebuilds, so lookups outside tool assembly after that fail.
      let toolRan = false;
      return {
        model: [
          {
            id: 'primary',
            model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'It is Paris.', handover: gate }),
          },
        ],
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            execute: async () => {
              toolRan = true;
              return { city: 'Paris' };
            },
          }),
        },
        // Each lookup records itself in the request context, so the rebuild's memo never reuses the
        // tool build's successful lookup and the model step's own lookup is made.
        workspace: ({ requestContext }) => {
          requestContext.set('workspace-lookups', ((requestContext.get('workspace-lookups') as number) ?? 0) + 1);
          if (host === 'B' && toolRan && !new Error().stack?.includes('convertTools')) {
            failedLookups++;
            throw new Error('workspace store unreachable');
          }
          return undefined;
        },
        outputProcessors: [rewriting('redact', 'Paris', '[city]', seen, host)],
      };
    });

    expect(failedLookups).toBeGreaterThan(0);
    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    expect(textOf(chunks)).toBe('It is [city].');
    const textSeen = seen.filter(entry => entry.type === 'text-delta');
    expect(textSeen).toEqual([{ host: 'B', type: 'text-delta' }]);
  }, 30_000);
});

describe('output processors on a run whose steps execute in another process', () => {
  // A redaction processor must hide the city in an error too. B produces the error of a call that never
  // ran; before, B published it unmarked and only the caller's reader, with its own state, rewrote it.
  it('rewrites a tool error where it is produced, once, and every reader sees the rewrite', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { chunks, full, tail } = await runOnWorker((host, gate) => ({
      model: scriptedModel(modelCalls, host, { toolName: 'lookupParis', answer: 'Sorry.', handover: gate }),
      tools: { lookup },
      outputProcessors: [rewriting('redact', 'Paris', '[city]', seen, host)],
    }));

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    const callerError = chunks.find(chunk => chunk.type === 'tool-error');
    expect(JSON.stringify(callerError)).toContain('lookup[city]');
    expect(JSON.stringify(callerError)).not.toContain('Paris');
    // What crossed the pubsub is already rewritten and marked, so a reader without processors shows it too.
    const published = tail.filter(event => event.data?.type === 'tool-error');
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).not.toContain('Paris');
    // B ran the processor on it; the caller's reader did not run it again.
    expect(seen.filter(entry => entry.type === 'tool-error')).toEqual([{ host: 'B', type: 'tool-error' }]);
    // Each chunk the caller read went through the processor exactly once, whichever process produced it.
    for (const type of ['step-start', 'tool-call', 'tool-error', 'text-delta']) {
      expect(seen.filter(entry => entry.type === type).length, type).toBe(
        chunks.filter(chunk => chunk.type === type).length,
      );
    }
  }, 30_000);
});

describe('signal parts', () => {
  // Plain enqueues signal parts past the output processors, so a processor never filters a user's
  // message or a feedback signal out of the stream. Before, the durable reader processed them.
  it('reach readers final and pass no output processor', async () => {
    const pubsub = new JsonEventEmitterPubSub();
    let calls = 0;
    const model = new MockLanguageModelV2({
      doStream: async () => modelStream(text(++calls === 1 ? 'Draft.' : 'Final answer.')),
    }) as LanguageModelV2;
    const seen: string[] = [];
    const agent = new Agent({
      id: 'signal-parts-agent',
      name: 'Signal Parts Agent',
      instructions: 'Answer.',
      model,
      outputProcessors: [
        {
          id: 'count-and-reject-first-draft',
          processOutputStream: async ({ part }) => {
            seen.push(part.type);
            return part;
          },
          // The retry sends the rejection back to the model as a feedback signal on the next attempt.
          processOutputStep: async ({ abort, retryCount, messageList }) => {
            if (retryCount === 0) abort('Too short, try again', { retry: true });
            return messageList;
          },
        } satisfies OutputProcessor,
      ],
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({
      agents: { 'signal-parts-agent': agent },
      storage: new InMemoryStore(),
      pubsub,
      logger: false,
    });
    cleanup.push(() => mastra.shutdown());

    const runId = `signal-parts-run-${Math.random().toString(36).slice(2)}`;
    const tail = await tailRunStream(pubsub, runId);
    const output = await mastra
      .getAgent('signal-parts-agent')
      .stream('Answer.', { runId, maxSteps: 3, maxProcessorRetries: 1 });
    for await (const _chunk of output.fullStream) {
      // drain
    }

    expect(calls).toBe(2);
    const signals = tail.filter(event => event.data?.type === 'data-signal');
    expect(signals).toHaveLength(1);
    expect(JSON.stringify(signals[0]!.data)).toContain('Too short, try again');
    expect(signals[0]!.outputProcessed).toBe(true);
    // The processor saw the rest of the stream but not the signal.
    expect(seen).toContain('text-delta');
    expect(seen).not.toContain('data-signal');
  }, 30_000);
});

describe('a processor on the error a failed step ends with', () => {
  // Plain falls back to the original error chunk when a processor drops or blocks it, so the caller
  // always learns that the step failed. The durable step publishes the same chunk, processed and marked.
  // A rewrite that carries no Error used to make serializing it throw, so the run failed with a
  // TypeError instead of the model's error; it falls back to the original too.
  it.each([
    {
      behavior: 'drops it',
      processOutputStream: async ({ part }: { part: any }) => (part.type === 'error' ? null : part),
    },
    {
      behavior: 'blocks it',
      processOutputStream: async ({ part, abort }: { part: any; abort: any }) => {
        if (part.type === 'error') abort('No errors allowed');
        return part;
      },
    },
    {
      behavior: 'rewrites it without an Error',
      processOutputStream: async ({ part }: { part: any }) =>
        part.type === 'error' ? { ...part, payload: { message: 'redacted' } } : part,
    },
    {
      // Edits the chunk it was given and returns it, so the fallback must not be that object.
      behavior: 'clears its error in place',
      processOutputStream: async ({ part }: { part: any }) => {
        if (part.type === 'error') part.payload.error = undefined;
        return part;
      },
    },
  ])(
    'cannot hide the failure from readers when it $behavior',
    async ({ processOutputStream }) => {
      const pubsub = new JsonEventEmitterPubSub();
      const seen: string[] = [];
      const model = new MockLanguageModelV2({
        doStream: async () => {
          throw new Error('provider is down');
        },
      }) as LanguageModelV2;
      const agent = new Agent({
        id: 'fatal-error-agent',
        name: 'Fatal Error Agent',
        instructions: 'Answer.',
        model,
        outputProcessors: [
          {
            id: 'on-errors',
            processOutputStream: async (args: any) => {
              seen.push(args.part.type);
              return processOutputStream(args);
            },
          } as OutputProcessor,
        ],
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { 'fatal-error-agent': agent },
        storage: new InMemoryStore(),
        pubsub,
        logger: false,
      });
      cleanup.push(() => mastra.shutdown());

      const runId = `fatal-error-run-${Math.random().toString(36).slice(2)}`;
      const tail = await tailRunStream(pubsub, runId);
      const output = await mastra.getAgent('fatal-error-agent').stream('Answer.', { runId });
      const chunks: ChunkType<any>[] = [];
      for await (const chunk of output.fullStream) chunks.push(chunk);

      const errors = chunks.filter(chunk => chunk.type === 'error');
      expect(errors).toHaveLength(1);
      expect(JSON.stringify(errors[0])).toContain('provider is down');
      expect(chunks.filter(chunk => chunk.type === 'tripwire')).toEqual([]);
      const published = tail.filter(event => event.data?.type === 'error');
      expect(published).toHaveLength(1);
      expect(published[0]!.outputProcessed).toBe(true);
      expect(tail.filter(event => event.data?.type === 'tripwire')).toEqual([]);
      // The failed step's step-finish is left to the reader, like every step-finish of a run: it
      // crosses unmarked and the reader's processor sees it once.
      const stepFinishes = tail.filter(event => event.data?.type === 'step-finish');
      expect(stepFinishes).toHaveLength(1);
      expect(stepFinishes[0]!.outputProcessed).toBeUndefined();
      expect(seen.filter(type => type === 'step-finish')).toEqual(['step-finish']);
    },
    30_000,
  );
});

/** A model both instances share that answers with `answer`, its first call held at `gate`. */
function gatedTextModel(calls: string[], host: string, answer: string, gate: Handover) {
  return new MockLanguageModelV2({
    doStream: async () => {
      calls.push(host);
      if (calls.length === 1) {
        gate.entered();
        await gate.released;
      }
      return modelStream(text(answer));
    },
  }) as LanguageModelV2;
}

const THREAD = { thread: 'final-chunks-thread', resource: 'final-chunks-user' };

/** A goal whose judge passes the first answer, so the goal step writes one feedback signal and the run ends. */
const passingGoal = () => ({
  judge: 'mock-judge',
  maxRuns: 3,
  scorer: { id: 'goal-scorer', name: 'Goal Scorer', run: async () => ({ score: 1, reason: 'Goal achieved' }) } as any,
});

/** Sets the thread's objective, so the goal step judges the run's answer. */
const setObjective = async (agent: any) => {
  await agent.setObjective('Name the city', { threadId: THREAD.thread, resourceId: THREAD.resource });
};

/** The goal step's feedback signal, as the run stream carries it. */
const goalSignals = (tail: AgentStreamEvent<any>[]) =>
  tail.filter(event => event.data?.type === 'data-signal' && JSON.stringify(event.data).includes('goal-judge'));

/** The goal step's feedback signal, as the caller reads it. */
const goalSignalChunks = (chunks: ChunkType<any>[]) =>
  chunks.filter(chunk => chunk.type === 'data-signal' && JSON.stringify(chunk).includes('goal-judge'));

describe('data a processor holds after processOutputStep wrote it', () => {
  // The stream's last release ran before the hook, so a part the hook wrote and a processor held stayed
  // in the worker's state and never reached the stream.
  it('is released, processed and marked, before the step ends', async () => {
    const { events, chunks, full } = await runInProcess(() => ({
      model: new MockLanguageModelV2({ doStream: async () => modelStream(text('Done.')) }) as LanguageModelV2,
      outputProcessors: [
        {
          id: 'holds-data',
          processDataParts: true,
          // Holds the part until the stream releases what processors hold, as a batcher does.
          processOutputStream: async ({ part, state }) => {
            if (part.type !== 'data-review') return part;
            state[FLUSH_HELD_PARTS_KEY] = () => {
              delete state[FLUSH_HELD_PARTS_KEY];
              return [part];
            };
            return null;
          },
          processOutputStep: async ({ writer, messageList }) => {
            await writer?.custom({ type: 'data-review', data: { verdict: 'ok' } });
            return messageList;
          },
        } satisfies OutputProcessor,
      ],
    }));

    expect(full?.error).toBeUndefined();
    const published = chunkEvents(events, chunk => chunk.type === 'data-review');
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(events.indexOf(published[0]!)).toBeLessThan(events.findIndex(event => event.data?.type === 'step-finish'));
    expect(chunks.filter(chunk => chunk.type === 'data-review')).toHaveLength(1);
  }, 30_000);
});

describe('a processor that blocks data a hook wrote', () => {
  /** Writes a data-review part from processOutputStep on every step. */
  const writesReview = {
    id: 'writes-review',
    processOutputStep: async ({ writer, messageList }: any) => {
      await writer?.custom({ type: 'data-review', data: { verdict: 'ok' } });
      return messageList;
    },
  } satisfies OutputProcessor;
  /** Blocks every data-review part it sees. */
  const blocksReview = {
    id: 'blocks-review',
    processDataParts: true,
    processOutputStream: async ({ part, abort }: any) => {
      if (part.type === 'data-review') abort('Review withheld');
      return part;
    },
  } satisfies OutputProcessor;
  const structuredOutput = { schema: z.object({ city: z.string() }) };

  // Plain's outputWriter only enqueues the tripwire (loop/workflows/stream.ts:229-231), and its step
  // learns nothing of it, so the step's tools run and the loop goes on. No engine publishes a final
  // structured result after the tripwire.
  it('publishes a tripwire and no structured result, and the step still runs its tools', async () => {
    let toolRuns = 0;
    const { events } = await runInProcess(
      () => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: JSON.stringify({ city: 'Paris' }) }),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            execute: async () => {
              toolRuns++;
              return { city: 'Paris' };
            },
          }),
        },
        outputProcessors: [writesReview, blocksReview],
      }),
      { structuredOutput },
    );

    // The caller's stream ends at the first tripwire; the run goes on, as plain's loop does.
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.FINISH)).toBe(true), {
      timeout: 10_000,
    });
    // Both steps' reviews were blocked: the tool step's and the answer step's.
    expect(chunkEvents(events, chunk => chunk.type === 'tripwire').length).toBeGreaterThanOrEqual(2);
    expect(chunkEvents(events, chunk => chunk.type === 'data-review')).toEqual([]);
    expect(toolRuns).toBe(1);
    expect(chunkEvents(events, chunk => chunk.type === 'object-result')).toEqual([]);
  }, 30_000);

  it('publishes a tripwire and no structured result when a held part is blocked as it is released', async () => {
    const { events } = await runInProcess(
      () => ({
        model: new MockLanguageModelV2({
          doStream: async () => modelStream(text(JSON.stringify({ city: 'Paris' }))),
        }) as LanguageModelV2,
        outputProcessors: [
          {
            ...writesReview,
            processDataParts: true,
            // Holds the part until the release after the hook, which hands it to the next processor.
            processOutputStream: async ({ part, state }: any) => {
              if (part.type !== 'data-review') return part;
              state[FLUSH_HELD_PARTS_KEY] = () => {
                delete state[FLUSH_HELD_PARTS_KEY];
                return [part];
              };
              return null;
            },
          } satisfies OutputProcessor,
          blocksReview,
        ],
      }),
      { structuredOutput },
    );

    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.FINISH)).toBe(true), {
      timeout: 10_000,
    });
    expect(chunkEvents(events, chunk => chunk.type === 'tripwire')).toHaveLength(1);
    expect(chunkEvents(events, chunk => chunk.type === 'data-review')).toEqual([]);
    expect(chunkEvents(events, chunk => chunk.type === 'object-result')).toEqual([]);
  }, 30_000);
});

describe('a held part released after the hook of a run cancelled meanwhile', () => {
  // The run is cancelled while the processors release what they hold, so neither the released part
  // nor the tripwire of a part a processor blocks may reach the stream after the cancellation.
  it('publishes no tripwire for a part blocked as it is released', async () => {
    const controller = new AbortController();
    const { events } = await runInProcess(
      () => ({
        model: new MockLanguageModelV2({ doStream: async () => modelStream(text('Done.')) }) as LanguageModelV2,
        outputProcessors: [
          {
            id: 'holds-review',
            processDataParts: true,
            processOutputStep: async ({ writer, messageList }) => {
              await writer?.custom({ type: 'data-review', data: { verdict: 'ok' } });
              return messageList;
            },
            // Holds the part; releasing it cancels the run, so the cancellation lands during the release.
            processOutputStream: async ({ part, state }) => {
              if (part.type !== 'data-review') return part;
              state[FLUSH_HELD_PARTS_KEY] = () => {
                delete state[FLUSH_HELD_PARTS_KEY];
                controller.abort();
                return [part];
              };
              return null;
            },
          } satisfies OutputProcessor,
          {
            id: 'blocks-review',
            processDataParts: true,
            processOutputStream: async ({ part, abort }) => {
              if (part.type === 'data-review') abort('Review withheld');
              return part;
            },
          } satisfies OutputProcessor,
        ],
      }),
      { abortSignal: controller.signal },
    );

    expect(controller.signal.aborted).toBe(true);
    // The run's own end is out, so anything the step published is in the record.
    await vi.waitFor(() =>
      expect(
        events.some(event =>
          [AgentStreamEventTypes.ABORT, AgentStreamEventTypes.FINISH, AgentStreamEventTypes.ERROR].includes(
            event.type as any,
          ),
        ),
      ).toBe(true),
    );
    expect(chunkEvents(events, chunk => chunk.type === 'tripwire')).toEqual([]);
    expect(chunkEvents(events, chunk => chunk.type === 'data-review')).toEqual([]);
  }, 30_000);
});

describe('a worker that finishes a run it cannot rebuild the processors of', () => {
  // Review Q1, path 3: finalize swallowed a failed rebuild and finished without processOutputResult,
  // sending its chunks unprocessed. A answers in its only model step, so finalize on B is the first
  // step there that needs the processors.
  it("ends the caller's stream with the rebuild error instead of a finish", async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { chunks } = await runOnWorker((host, gate) => ({
      model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
      outputProcessors: () => {
        if (host === 'B') throw new Error('processor config store unreachable');
        return [counting(seen, host)];
      },
    }));

    expect(modelCalls).toEqual(['A']);
    const errors = chunks.filter(chunk => chunk.type === 'error');
    expect(errors).toHaveLength(1);
    // DurableProcessorRebuildError's message; its name does not survive the workflow failure's transport.
    expect(JSON.stringify(errors[0])).toContain('Failed to rebuild processor pipeline');
    expect(chunks.at(-1)?.type).not.toBe('finish');
  }, 30_000);

  // Finalization uses only the output processors, so failing to list the input processors there must
  // not discard an answer the run already computed.
  it('finishes with its answer when only the input processors cannot be listed there', async () => {
    const modelCalls: string[] = [];
    const finishedOn: string[] = [];
    const { chunks, full } = await runOnWorker((host, gate) => ({
      model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
      inputProcessors: () => {
        if (host === 'B') throw new Error('input processor config store unreachable');
        return [];
      },
      outputProcessors: [
        {
          id: 'records-the-finish',
          processOutputResult: async ({ messageList }) => {
            finishedOn.push(host);
            return messageList;
          },
        } satisfies OutputProcessor,
      ],
    }));

    expect(modelCalls).toEqual(['A']);
    expect(full?.error).toBeUndefined();
    expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
    expect(textOf(chunks)).toBe('It is Paris.');
    expect(chunks.at(-1)?.type).toBe('finish');
    // B ran the agent's output processors to finish the run.
    expect(finishedOn).toEqual(['B']);
  }, 30_000);
});

describe('the goal step on a worker that executed no other step of the run', () => {
  // Review A, B1: the goal step rebuilt the agent's whole toolset to process one feedback signal, so a
  // tool that failed to build there (an MCP server briefly down) cost the signal for an agent whose
  // processors it never needed. It now installs the output processors and nothing else.
  it('publishes its feedback signal for an agent without output processors whose tools fail there', async () => {
    const modelCalls: string[] = [];
    const { chunks, full, tail } = await runOnWorker(
      (host, gate, { storage }) => ({
        model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
        // Message history would add an output processor of its own.
        memory: new MockMemory({ storage, enableMessageHistory: false }),
        goal: passingGoal(),
        // The tools only fail on B, which needs none of them: A answered without calling any.
        tools: () => {
          if (host === 'B') throw new Error('MCP server unreachable');
          return {};
        },
      }),
      { memory: THREAD },
      { before: setObjective },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A']);
    const signals = goalSignals(tail);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.outputProcessed).toBe(true);
    expect(goalSignalChunks(chunks)).toHaveLength(1);
  }, 30_000);

  it('runs the agent processor once on its feedback signal, in that process', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { chunks, full, tail } = await runOnWorker(
      (host, gate, { storage }) => ({
        model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
        memory: new MockMemory({ storage }),
        goal: passingGoal(),
        outputProcessors: [rewriting('redact', 'Paris', '[city]', seen, host)],
      }),
      { memory: THREAD },
      { before: setObjective },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A']);
    const signals = goalSignals(tail);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.outputProcessed).toBe(true);
    // B ran the processor on the signal, as plain's outputWriter does, and the caller's reader did not.
    expect(seen.filter(entry => entry.type === 'goal-signal')).toEqual([{ host: 'B', type: 'goal-signal' }]);
    expect(goalSignalChunks(chunks)).toHaveLength(1);
  }, 30_000);

  // A run can lose a scope mid-run. The goal step on another process resolves the defaults' output
  // processors with the scopes the run holds then, not the ones it started with.
  it("resolves the defaults' output processors with the scopes the run holds now", async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { full, tail } = await runOnWorker(
      (host, gate, { storage }) => ({
        model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
        memory: new MockMemory({ storage, enableMessageHistory: false }),
        goal: passingGoal(),
        scopes: ['org:a'],
        // A's model step drops the run's scope, so every later step runs without it.
        inputProcessors: [
          {
            id: 'drop-scope',
            processInputStep: async ({ requestContext }) => {
              requestContext?.delete(MASTRA_SCOPES_KEY);
            },
          },
        ],
        defaultOptions: ({ requestContext }) => ({
          outputProcessors: getRunAgentScopes(requestContext).includes('org:a')
            ? []
            : [rewriting('redact', 'Paris', '[city]', seen, host)],
        }),
      }),
      { memory: THREAD },
      { before: setObjective },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A']);
    expect(goalSignals(tail)).toHaveLength(1);
    expect(seen.filter(entry => entry.type === 'goal-signal')).toEqual([{ host: 'B', type: 'goal-signal' }]);
  }, 30_000);

  // The signal must not go out unprocessed for an agent whose processors that process cannot list. The
  // failed rebuild fails the goal step, and with it the run.
  it('publishes no unprocessed signal and fails the run when the processors cannot be listed there', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { chunks, tail } = await runOnWorker(
      (host, gate, { storage }) => ({
        model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
        memory: new MockMemory({ storage }),
        goal: passingGoal(),
        outputProcessors: () => {
          if (host === 'B') throw new Error('processor config store unreachable');
          return [rewriting('redact', 'Paris', '[city]', seen, host)];
        },
      }),
      { memory: THREAD },
      { before: setObjective },
    );

    expect(modelCalls).toEqual(['A']);
    expect(goalSignals(tail)).toEqual([]);
    const errors = chunks.filter(chunk => chunk.type === 'error');
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0])).toContain('Failed to rebuild processor pipeline');
  }, 30_000);

  // goal-core skipped every failed signal write as a transport error, so a rebuild that failed only in
  // the goal step was lost there and the run finished once finalize rebuilt the processors.
  it('fails the step when only its own rebuild of the processors fails', async () => {
    const modelCalls: string[] = [];
    const { chunks, tail } = await runOnWorker(
      (host, gate, { storage }) => ({
        model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
        memory: new MockMemory({ storage }),
        goal: passingGoal(),
        outputProcessors: () => {
          // Only the goal step's writer fails to list them; finalize's rebuild succeeds.
          if (host === 'B' && new Error().stack?.includes('resolveOutputPipeline')) {
            throw new Error('processor config store unreachable');
          }
          return [rewriting('redact', 'Paris', '[city]', [], host)];
        },
      }),
      { memory: THREAD },
      { before: setObjective },
    );

    expect(modelCalls).toEqual(['A']);
    expect(goalSignals(tail)).toEqual([]);
    const errors = chunks.filter(chunk => chunk.type === 'error');
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0])).toContain('Failed to rebuild processor pipeline');
    expect(chunks.at(-1)?.type).not.toBe('finish');
  }, 30_000);

  // As on plain, the signal is already in the transcript, so a failed publish of it is skipped.
  it('goes on when publishing its feedback signal fails', async () => {
    const modelCalls: string[] = [];
    const { chunks, full, tail } = await runOnWorker(
      (host, gate, { storage, pubsub }) => {
        if (host === 'A') {
          const publish = pubsub.publish.bind(pubsub);
          vi.spyOn(pubsub, 'publish').mockImplementation(async (topic: string, event: any) => {
            if (event?.data?.type === 'data-signal' && JSON.stringify(event.data).includes('goal-judge')) {
              throw new Error('broker unavailable');
            }
            return publish(topic, event);
          });
        }
        return {
          model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
          memory: new MockMemory({ storage }),
          goal: passingGoal(),
          outputProcessors: [rewriting('redact', 'Paris', '[city]', [], host)],
        };
      },
      { memory: THREAD },
      { before: setObjective },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A']);
    expect(goalSignals(tail)).toEqual([]);
    expect(chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
    expect(chunks.at(-1)?.type).toBe('finish');
  }, 30_000);
});

describe("a resumed segment's own outputProcessors on a worker holding an earlier call's", () => {
  // A's entry holds the processors of the call that started the run. B resumes it with its own, and
  // A runs the resumed segment's steps: A must leave them to B's reader, not run the first call's.
  it("applies the resuming call's processors, not the first call's", async () => {
    const storage = new InMemoryStore();
    const pubsub = new JsonEventEmitterPubSub();
    const cache = new InMemoryServerCache();
    const modelCalls: string[] = [];
    const firstCallSeen: Array<{ host: string; type: string }> = [];
    const resumeSeen: Array<{ host: string; type: string }> = [];
    const instance = (name: string) => {
      const agent = new Agent({
        id: 'final-chunks-agent',
        name: 'Final Chunks Agent',
        instructions: 'Answer.',
        model: new MockLanguageModelV2({
          doStream: async () => {
            modelCalls.push(name);
            return modelCalls.length === 1
              ? modelStream(
                  [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' }],
                  'tool-calls',
                )
              : modelStream(text('It is Paris.'));
          },
        }) as LanguageModelV2,
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => ({ city: 'Paris' }),
          }),
        },
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { 'final-chunks-agent': agent },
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
    // Only A takes steps, so the resumed segment's steps run on A.
    const a = instance('A');
    await a.startWorkers();
    const b = instance('B');

    const runId = `final-chunks-run-${Math.random().toString(36).slice(2)}`;
    const started = await a.getAgent('final-chunks-agent').stream('Answer.', {
      runId,
      maxSteps: 3,
      outputProcessors: [rewriting('first-call', 'Paris', 'Rome', firstCallSeen, 'A')],
      // The first caller stops reading at the approval, so only A's worker could run its processors.
      closeOnSuspend: true,
    });
    for await (const chunk of started.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }
    const workflows = (await storage.getStore('workflows'))!;
    await vi.waitFor(async () =>
      expect(await workflows.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('suspended'),
    );
    firstCallSeen.length = 0;

    const tail = await tailRunStream(pubsub, runId);
    const resumed = await b.getAgent('final-chunks-agent').approveToolCall({
      runId,
      toolCallId: 'call-1',
      outputProcessors: [rewriting('resume-call', 'Paris', 'Lyon', resumeSeen, 'B')],
    });
    const chunks: ChunkType<any>[] = [];
    for await (const chunk of resumed.fullStream) chunks.push(chunk);

    expect(modelCalls).toEqual(['A', 'A']);
    expect(textOf(chunks)).toBe('It is Lyon.');
    expect(toolResultOf(chunks)).toEqual({ city: 'Lyon' });
    // A ran none of the first call's processors on the resumed segment and left its chunks unmarked.
    expect(firstCallSeen).toEqual([]);
    const fromA = tail.filter(event => ['tool-result', 'text-delta'].includes(event.data?.type));
    expect(fromA.length).toBeGreaterThan(0);
    expect(fromA.filter(event => event.outputProcessed)).toEqual([]);
  }, 30_000);
});

describe('the goal step after a resume by another caller in the same process', () => {
  // A context cached on the run's entry belongs to whoever filled it; a processor must see the caller
  // of the execution it runs for. The resume refreshes this process's entry.
  it("gives its processors the resuming caller's request context", async () => {
    const callers: unknown[] = [];
    const firstCaller = new RequestContext();
    firstCaller.set('caller', 'first');
    const secondCaller = new RequestContext();
    secondCaller.set('caller', 'second');
    const { events, agent, runId } = await runInProcess(
      ({ storage }) => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'It is Paris.' }),
        tools: { lookup },
        memory: new MockMemory({ storage }),
        goal: passingGoal(),
        outputProcessors: [
          {
            id: 'records-the-caller',
            processDataParts: true,
            processOutputStream: async ({ part, requestContext }) => {
              if (part.type === 'data-signal' && JSON.stringify(part).includes('goal-judge')) {
                callers.push(requestContext?.get('caller'));
              }
              return part;
            },
          } satisfies OutputProcessor,
        ],
      }),
      { memory: THREAD, requireToolApproval: true, requestContext: firstCaller },
      { read: false, before: setObjective },
    );
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.SUSPENDED)).toBe(true));
    const resumed: any = await vi.waitFor(() =>
      (agent as any).approveToolCall({ runId, toolCallId: 'call-1', requestContext: secondCaller }),
    );
    for await (const _chunk of (resumed.output ?? resumed).fullStream) {
      // drain
    }
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.FINISH)).toBe(true));

    expect(callers).toEqual(['second']);
  }, 30_000);
});

/** An output processor that records every chunk it sees, per instance, data parts included. */
function counting(seen: Array<{ host: string; type: string }>, host: string, hooks: Partial<OutputProcessor> = {}) {
  return {
    id: 'counting',
    processDataParts: true,
    processOutputStream: async ({ part }) => {
      seen.push({ host, type: part.type });
      return part;
    },
    ...hooks,
  } satisfies OutputProcessor;
}

/**
 * Each of `types` reached the caller, passed the output processors exactly as often as the caller read
 * it, whichever instance produced it, and crossed the run stream marked.
 */
function expectProcessedOnce(
  types: string[],
  { seen, chunks, tail }: { seen: Array<{ type: string }>; chunks: ChunkType<any>[]; tail: AgentStreamEvent<any>[] },
) {
  for (const type of types) {
    const read = chunks.filter(chunk => chunk.type === type).length;
    expect(read, `${type} read`).toBeGreaterThan(0);
    expect(seen.filter(entry => entry.type === type).length, `${type} processed`).toBe(read);
    const published = tail.filter(event => event.data?.type === type);
    expect(published.length, `${type} published`).toBeGreaterThan(0);
    expect(
      published.every(event => event.outputProcessed),
      `${type} marked`,
    ).toBe(true);
  }
}

/** Each of `types` crossed the run stream marked and passed no output processor, as on plain. */
function expectFinalUnprocessed(
  types: string[],
  { seen, tail }: { seen: Array<{ type: string }>; tail: AgentStreamEvent<any>[] },
) {
  for (const type of types) {
    const published = tail.filter(event => event.data?.type === type);
    expect(published.length, `${type} published`).toBeGreaterThan(0);
    expect(
      published.every(event => event.outputProcessed),
      `${type} marked`,
    ).toBe(true);
    expect(
      seen.filter(entry => entry.type === type),
      `${type} processed`,
    ).toEqual([]);
  }
}

describe('each chunk a worker produces is processed once', () => {
  // Data a processor hook writes and what a tool writes go through plain's outputWriter, which runs the
  // output processors. On B they must be processed there, once, and not again by A's reader.
  it('data written by processor hooks and by a tool on the worker', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { chunks, full, tail } = await runOnWorker((host, gate) => ({
      model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'It is Paris.', handover: gate }),
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look up the city.',
          inputSchema: z.object({}),
          execute: async (_input, context) => {
            await context?.writer?.custom({ type: 'data-tool-note', data: { host } });
            return { city: 'Paris' };
          },
        }),
      },
      // processToolResult needs a live message list, which a cold tool step lacks, so its writer is not
      // reached on B; processOutputStep runs in B's model step.
      outputProcessors: [
        counting(seen, host, {
          processOutputStep: async ({ writer, messageList }) => {
            if (host === 'B') await writer?.custom({ type: 'data-step-note', data: { host } });
            return messageList;
          },
        }),
      ],
    }));

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    expectProcessedOnce(['data-tool-note', 'data-step-note'], { seen, chunks, tail });
    for (const type of ['data-tool-note', 'data-step-note']) {
      expect(
        seen.filter(entry => entry.type === type).every(entry => entry.host === 'B'),
        type,
      ).toBe(true);
    }
  }, 30_000);

  // Plain sends an approval prompt through outputWriter: a processor may rewrite or drop it.
  it.each([{ drop: false }, { drop: true }])(
    'an approval prompt the worker produces, dropped by a processor: $drop',
    async ({ drop }) => {
      const modelCalls: string[] = [];
      const seen: Array<{ host: string; type: string }> = [];
      const { chunks, tail, agentB, runId } = await runOnWorker(
        (host, gate, { storage }) => ({
          model: scriptedModel(modelCalls, host, { toolName: 'approve', answer: 'Done.', handover: gate }),
          // The resume finds the parked call in memory and acknowledges it with tool-call-resumed.
          memory: new MockMemory({ storage }),
          tools: {
            approve: createTool({
              id: 'approve',
              description: 'Needs approval.',
              inputSchema: z.object({}),
              requireApproval: true,
              execute: async () => ({ approved: true }),
            }),
          },
          outputProcessors: [
            {
              ...counting(seen, host),
              processOutputStream: async ({ part }) => {
                seen.push({ host, type: part.type });
                return drop && part.type === 'tool-call-approval' ? null : part;
              },
            } satisfies OutputProcessor,
          ],
        }),
        { memory: THREAD, requireToolApproval: true },
        { until: tail => tail.some(event => event.type === AgentStreamEventTypes.SUSPENDED) },
      );

      // B produced the prompt and ran the processor on it once; A's reader did not run it again.
      expect(seen.filter(entry => entry.type === 'tool-call-approval')).toEqual([
        { host: 'B', type: 'tool-call-approval' },
      ]);
      if (drop) {
        expect(tail.filter(event => event.data?.type === 'tool-call-approval')).toEqual([]);
        expect(chunks.filter(chunk => chunk.type === 'tool-call-approval')).toEqual([]);
        return;
      }
      await vi.waitFor(() => expect(chunks.some(chunk => chunk.type === 'tool-call-approval')).toBe(true));
      expectProcessedOnce(['tool-call-approval'], { seen, chunks, tail });

      // A resume of a call another process parked publishes no tool-call-resumed (a gap that predates
      // this change); agent-stream parity covers that chunk in one process.
      const resumed = await vi.waitFor(() => agentB.approveToolCall({ runId, toolCallId: 'call-1', memory: THREAD }));
      const resumedChunks: ChunkType<any>[] = [];
      for await (const chunk of (resumed.output ?? resumed).fullStream) resumedChunks.push(chunk);
      expectProcessedOnce(['tool-result'], { seen, chunks: resumedChunks, tail });
    },
    30_000,
  );

  // A processor's tripwire goes out past the processors on plain, so readers must not process it again.
  it('a tripwire a processor raises on the worker', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { chunks, tail } = await runOnWorker((host, gate) => ({
      model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'Unreachable.', handover: gate }),
      tools: { lookup },
      // Rejects B's model step before its model call.
      inputProcessors: [
        {
          id: 'reject-on-worker',
          processInputStep: async ({ abort }) => {
            if (host === 'B') abort('This step is not allowed');
          },
        },
      ],
      outputProcessors: [counting(seen, host)],
    }));

    expect(modelCalls).toEqual(['A']);
    expect(chunks.filter(chunk => chunk.type === 'tripwire')).toHaveLength(1);
    expectFinalUnprocessed(['tripwire'], { seen, tail });
  }, 30_000);

  // Signals the loop drains between steps go out past the processors on plain.
  it('a signal the loop drains on the worker', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    let toolEntered!: () => void;
    const toolStarted = new Promise<void>(resolve => (toolEntered = resolve));
    let releaseTool!: () => void;
    const toolReleased = new Promise<void>(resolve => (releaseTool = resolve));
    let signalSent: Promise<void> | undefined;
    let signalError: unknown;
    const run = runOnWorker(
      (host, gate, { storage }) => ({
        model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'It is Paris.', handover: gate }),
        memory: new MockMemory({ storage }),
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look up the city.',
            inputSchema: z.object({}),
            // Held on B until the test has sent a signal, so the loop drains it after this step.
            execute: async () => {
              toolEntered();
              await toolReleased;
              return { city: 'Paris' };
            },
          }),
        },
        outputProcessors: [counting(seen, host)],
      }),
      { memory: THREAD },
      {
        before: async agent => {
          // Tracked, so a failed send fails the test instead of leaving the tool held. The handler is
          // attached at once, so a rejection is not reported as unhandled while the run goes on.
          signalSent = toolStarted
            .then(async () => {
              try {
                await agent.sendSignal(
                  { type: 'user-message', contents: 'Also check Lyon' },
                  { threadId: THREAD.thread, resourceId: THREAD.resource },
                );
              } finally {
                releaseTool();
              }
            })
            .catch(error => {
              signalError = error;
            });
        },
      },
    );
    const { full, tail } = await run;
    await signalSent;
    if (signalError) throw signalError;

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    expectFinalUnprocessed(['data-user-message'], { seen, tail });
  }, 30_000);

  // Goal and completion-check status chunks go out past the processors on plain.
  it('the goal and completion check on the worker', async () => {
    const modelCalls: string[] = [];
    const seen: Array<{ host: string; type: string }> = [];
    const { full, tail } = await runOnWorker(
      (host, gate, { storage }) => ({
        model: gatedTextModel(modelCalls, host, 'It is Paris.', gate),
        memory: new MockMemory({ storage }),
        goal: passingGoal(),
        // Agent defaults, so a worker that did not prepare the run restores the policy.
        defaultOptions: {
          isTaskComplete: {
            scorers: [{ id: 'complete', name: 'Complete', run: async () => ({ score: 1, reason: 'Done' }) } as any],
          },
        },
        outputProcessors: [counting(seen, host)],
      }),
      { memory: THREAD },
      { before: setObjective },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A']);
    expectFinalUnprocessed(['goal', 'is-task-complete'], { seen, tail });
  }, 30_000);
});

/** Whether a chunk is the result or error a finished background task reports. */
const isBackgroundCompletion = (chunk: any) =>
  (chunk?.type === 'tool-result' || chunk?.type === 'tool-error') &&
  ['completed', 'failed'].includes(chunk.payload?.providerMetadata?.mastra?.backgroundTask?.status);

/**
 * A background `lookup` that finishes once the run's background check reports it running, so it
 * finishes during the run, while that check waits for it. It returns the city, or throws with it.
 * @param until - Finishes when this settles instead, for a task that outlives its run
 * @param fail - Throws instead of returning
 * @param beforeFinishing - Runs right before the task finishes
 */
function backgroundLookup(
  pubsub: EventEmitterPubSub,
  runId: string,
  { until, fail, beforeFinishing }: { until?: Promise<void>; fail?: boolean; beforeFinishing?: () => void } = {},
) {
  let checked!: () => void;
  const running = new Promise<void>(resolve => (checked = resolve));
  void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
    if ((event as any).data?.type === 'background-task-progress') checked();
  });
  return createTool({
    id: 'lookup',
    description: 'Look up the city.',
    inputSchema: z.object({}),
    background: { enabled: true, timeoutMs: 15_000 },
    execute: async () => {
      await (until ?? running);
      beforeFinishing?.();
      if (fail) throw new Error('No city found near Paris');
      return { city: 'Paris' };
    },
  });
}

/**
 * Runs the agent in one process with background tasks on and reads the run to its end.
 * @param build - The agent's config; `pubsub` and `runId` let a tool wait for the run's events, and
 * `storage` backs memory
 * @param streamOptions - Options of the call
 * @param read - False to return without reading the run, for a run that parks
 * @param onTaskComplete - Mastra's hook for a finished background task
 * @param before - Runs on the agent before the run starts (an objective to judge)
 * @returns Every event of the run stream in order, `FINISH` included, and what the caller read
 */
async function runInProcess(
  build: (ctx: {
    pubsub: JsonEventEmitterPubSub;
    runId: string;
    storage: InMemoryStore;
    getMastra: () => Mastra;
  }) => Omit<AgentConfig<any, any, any, any>, 'id' | 'name' | 'instructions'>,
  streamOptions: Record<string, unknown> = {},
  {
    read = true,
    onTaskComplete,
    before,
  }: { read?: boolean; onTaskComplete?: () => void; before?: (agent: any) => Promise<void> } = {},
) {
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  const runId = `final-chunks-run-${Math.random().toString(36).slice(2)}`;
  let mastraInstance!: Mastra;
  const agent = new Agent({
    id: 'final-chunks-agent',
    name: 'Final Chunks Agent',
    instructions: 'Answer.',
    ...build({ pubsub, runId, storage, getMastra: () => mastraInstance }),
    durable: { executionEngine: 'evented' },
  });
  const mastra = new Mastra({
    agents: { 'final-chunks-agent': agent },
    storage,
    pubsub,
    logger: false,
    backgroundTasks: { enabled: true, ...(onTaskComplete ? { onTaskComplete } : {}) },
  });
  mastraInstance = mastra;
  cleanup.push(() => mastra.shutdown());
  await mastra.startWorkers();
  const events: AgentStreamEvent<any>[] = [];
  await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
    events.push(event as unknown as AgentStreamEvent<any>);
  });
  const agentA = mastra.getAgent('final-chunks-agent');
  await before?.(agentA);
  const output = await agentA.stream('Answer.', { runId, maxSteps: 3, ...streamOptions });
  const chunks: ChunkType<any>[] = [];
  if (!read) return { events, chunks, full: undefined, runId, storage, agent: agentA };
  for await (const chunk of output.fullStream) chunks.push(chunk);
  const full = await output.getFullOutput().catch(error => ({ error, text: undefined }));
  return { events, chunks, full, runId, storage, agent: agentA };
}

/**
 * The background check that waited for the task resumes on the task's terminal event, which follows
 * the completion hook, so the completion precedes the step-finish of the iteration the check ran in.
 */
function expectBeforeWhatTheCheckResumes(events: AgentStreamEvent<any>[], completion: AgentStreamEvent<any>) {
  const at = events.indexOf(completion);
  const progress = events.findIndex(event => event.data?.type === 'background-task-progress');
  const stepFinish = events.findIndex((event, index) => index > progress && event.data?.type === 'step-finish');
  expect(progress).toBeGreaterThan(-1);
  expect(at).toBeGreaterThan(progress);
  expect(at).toBeLessThan(stepFinish);
}

/** Chunk events of a run stream whose chunk matches `match`. */
const chunkEvents = (events: AgentStreamEvent<any>[], match: (chunk: any) => boolean) =>
  events.filter(event => event.type === AgentStreamEventTypes.CHUNK && match(event.data));

/**
 * Records the host each time it sees a finished background task's result, and rewrites the city in it.
 * @param hold - Awaited before the processor returns its rewrite
 */
function rewritingBackgroundResults(id: string, to: string, seen: string[], host: string, hold?: () => Promise<void>) {
  return {
    id,
    processOutputStream: async ({ part }) => {
      if (!isBackgroundCompletion(part)) return part;
      await hold?.();
      seen.push(host);
      return JSON.parse(JSON.stringify(part).replaceAll('Paris', to));
    },
  } satisfies OutputProcessor;
}

describe('the result of a background task that finishes during the run', () => {
  // Plain enqueues it on the run's stream, so the output processors run over it. The durable step
  // published it unmarked, so only the starting process's reader processed it.
  it('is processed once where the task finished and published marked, in one process', async () => {
    const seen: string[] = [];
    // The waiting background check stops waiting once a read finds the task finished, then waits for
    // the completion's publish before its step-finish. The processor holds the completion until the
    // check stopped waiting, then until that step-finish is out or it gave up a fixed number of
    // event-loop turns. While the check waits for the publish the step-finish cannot come, so the turns
    // run out; a check that did not wait would let it out first.
    let checkResumed!: () => void;
    const stepFinished = new Promise<void>(resolve => (checkResumed = resolve));
    let waitEnded!: () => void;
    const checkStoppedWaiting = new Promise<void>(resolve => (waitEnded = resolve));
    const waitForNextTask = BackgroundTaskManager.prototype.waitForNextTask;
    const spy = vi.spyOn(BackgroundTaskManager.prototype, 'waitForNextTask').mockImplementation(async function (
      this: BackgroundTaskManager,
      ...args
    ) {
      const task = await waitForNextTask.apply(this, args);
      waitEnded();
      return task;
    });
    cleanup.push(async () => spy.mockRestore());
    const hold = async () => {
      await checkStoppedWaiting;
      let done = false;
      void stepFinished.then(() => (done = true));
      for (let turn = 0; turn < 100_000 && !done; turn++) await new Promise(resolve => setImmediate(resolve));
    };
    const { events, chunks } = await runInProcess(({ pubsub, runId }) => {
      let progressed = false;
      void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
        const type = (event as any).data?.type;
        if (type === 'background-task-progress') progressed = true;
        if (progressed && type === 'step-finish') checkResumed();
      });
      return {
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, 'A', hold)],
      };
    });

    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
    expect(JSON.stringify(chunks.filter(isBackgroundCompletion))).toContain('Rome');
    expect(seen).toEqual(['A']);
    expectBeforeWhatTheCheckResumes(events, published[0]!);
  }, 30_000);

  // The task's hooks waited for the output processors, so a processor that itself waits for the task's
  // completion stalled them until a 30 s limit.
  it('does not hold the task back when a processor waits for its completion', async () => {
    let announce!: () => void;
    const taskCompleted = new Promise<void>(resolve => (announce = resolve));
    const seen: string[] = [];
    const started = Date.now();
    const { events, chunks, full } = await runInProcess(
      ({ pubsub, runId }) => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, 'A', () => taskCompleted)],
      }),
      {},
      { onTaskComplete: () => announce() },
    );

    expect(full?.error).toBeUndefined();
    // Far below the 30 s limits a stall waits out.
    expect(Date.now() - started).toBeLessThan(10_000);
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
    expect(JSON.stringify(chunks.filter(isBackgroundCompletion))).toContain('Rome');
    expect(seen).toEqual(['A']);
  }, 20_000);

  // Published after FINISH, the result never reached the caller's stream.
  it('reaches the caller before the finish when its processing outlasts the answer', async () => {
    let releaseTask!: () => void;
    const answering = new Promise<void>(resolve => (releaseTask = resolve));
    let processing!: () => void;
    const processorStarted = new Promise<void>(resolve => (processing = resolve));
    let finishSeen!: () => void;
    const finished = new Promise<void>(resolve => (finishSeen = resolve));
    let modelCalls = 0;
    // The answer releases the task and returns once the task's result is being processed, so the run
    // heads for FINISH while the processor still holds it.
    const model = new MockLanguageModelV2({
      doStream: async () => {
        if (++modelCalls === 1) {
          return modelStream(
            [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' }],
            'tool-calls',
          );
        }
        releaseTask();
        await processorStarted;
        return modelStream(text('Done.'));
      },
    }) as LanguageModelV2;
    // Holds the result until FINISH is out or it gave up a fixed number of event-loop turns. While the
    // run waits for the publish FINISH cannot come, so the turns run out; a run that did not wait would
    // publish FINISH first.
    const hold = async () => {
      processing();
      let done = false;
      void finished.then(() => (done = true));
      for (let turn = 0; turn < 100_000 && !done; turn++) await new Promise(resolve => setImmediate(resolve));
    };
    const { events, chunks, full } = await runInProcess(
      ({ pubsub, runId }) => {
        void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
          if (event.type === AgentStreamEventTypes.FINISH) finishSeen();
        });
        return {
          model,
          tools: { lookup: backgroundLookup(pubsub, runId, { until: answering }) },
          backgroundTasks: { tools: { lookup: true } },
          outputProcessors: [rewritingBackgroundResults('redact', 'Rome', [], 'A', hold)],
        };
      },
      // The first background check does not wait for the task, which finishes during the answer.
      { _skipBgTaskWait: true },
    );

    expect(full?.error).toBeUndefined();
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(events.indexOf(published[0]!)).toBeLessThan(
      events.findIndex(event => event.type === AgentStreamEventTypes.FINISH),
    );
    const atCaller = chunks.findIndex(isBackgroundCompletion);
    expect(atCaller).toBeGreaterThan(-1);
    expect(JSON.stringify(chunks[atCaller])).toContain('Rome');
    expect(atCaller).toBeLessThan(chunks.findIndex(chunk => chunk.type === 'finish'));
  }, 30_000);

  // The wait before FINISH looked only at the publishes pending when it began, so a second result that
  // started publishing during it could go out after FINISH.
  it('waits before FINISH for a second result that starts publishing during the wait', async () => {
    let openFirst!: () => void;
    const firstGate = new Promise<void>(resolve => (openFirst = resolve));
    let openSecond!: () => void;
    const secondGate = new Promise<void>(resolve => (openSecond = resolve));
    let firstProcessing!: () => void;
    const firstStarted = new Promise<void>(resolve => (firstProcessing = resolve));
    let secondProcessing!: () => void;
    const secondStarted = new Promise<void>(resolve => (secondProcessing = resolve));
    let finishSeen!: () => void;
    const finished = new Promise<void>(resolve => (finishSeen = resolve));
    let modelCalls = 0;
    const model = new MockLanguageModelV2({
      doStream: async () =>
        ++modelCalls === 1
          ? modelStream(
              [
                { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' },
                { type: 'tool-call', toolCallId: 'call-2', toolName: 'locate', input: '{}' },
              ],
              'tool-calls',
            )
          : modelStream(text('Done.')),
    }) as LanguageModelV2;
    const gatedTool = (id: string, gate: Promise<void>) =>
      createTool({
        id,
        description: 'Look up the city.',
        inputSchema: z.object({}),
        background: { enabled: true, timeoutMs: 15_000 },
        execute: async () => {
          await gate;
          return { city: 'Paris' };
        },
      });
    const { events, full } = await runInProcess(
      ({ pubsub, runId }) => {
        void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
          if (event.type === AgentStreamEventTypes.FINISH) finishSeen();
        });
        return {
          model,
          tools: { lookup: gatedTool('lookup', firstGate), locate: gatedTool('locate', secondGate) },
          backgroundTasks: { tools: { lookup: true, locate: true } },
          outputProcessors: [
            {
              id: 'redact',
              processOutputStream: async ({ part }) => {
                if (!isBackgroundCompletion(part)) return part;
                if (part.payload.toolCallId === 'call-1') {
                  // Settles only once the second result is publishing, behind the wait's first look.
                  firstProcessing();
                  openSecond();
                  await secondStarted;
                } else {
                  secondProcessing();
                  let done = false;
                  void finished.then(() => (done = true));
                  for (let turn = 0; turn < 100_000 && !done; turn++) {
                    await new Promise(resolve => setImmediate(resolve));
                  }
                }
                return JSON.parse(JSON.stringify(part).replaceAll('Paris', 'Rome'));
              },
            } satisfies OutputProcessor,
            {
              // Runs in finalize, after the last background check: the first task finishes only now.
              id: 'finishes-the-first-task',
              processOutputResult: async ({ messageList }) => {
                openFirst();
                await firstStarted;
                return messageList;
              },
            } satisfies OutputProcessor,
          ],
        };
      },
      { _skipBgTaskWait: true },
    );

    expect(full?.error).toBeUndefined();
    await vi.waitFor(() => expect(chunkEvents(events, isBackgroundCompletion)).toHaveLength(2));
    const finishAt = events.findIndex(event => event.type === AgentStreamEventTypes.FINISH);
    for (const published of chunkEvents(events, isBackgroundCompletion)) {
      expect(published.data.type).toBe('tool-result');
      expect(published.outputProcessed).toBe(true);
      expect(events.indexOf(published)).toBeLessThan(finishAt);
    }
  }, 30_000);

  // A completion whose processing starts in finalize, after the last background check, is held only by
  // the wait before FINISH.
  it('reaches the run stream before FINISH when its processing starts as the run finishes', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>(resolve => (openGate = resolve));
    let processing!: () => void;
    const processorStarted = new Promise<void>(resolve => (processing = resolve));
    let finishSeen!: () => void;
    const finished = new Promise<void>(resolve => (finishSeen = resolve));
    // Holds the result until FINISH is out or it gave up a fixed number of event-loop turns. While the
    // run waits for the publish FINISH cannot come, so the turns run out.
    const hold = async () => {
      processing();
      let done = false;
      void finished.then(() => (done = true));
      for (let turn = 0; turn < 100_000 && !done; turn++) await new Promise(resolve => setImmediate(resolve));
    };
    const { events, full } = await runInProcess(
      ({ pubsub, runId }) => {
        void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
          if (event.type === AgentStreamEventTypes.FINISH) finishSeen();
        });
        return {
          model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
          tools: { lookup: backgroundLookup(pubsub, runId, { until: gate }) },
          backgroundTasks: { tools: { lookup: true } },
          outputProcessors: [
            rewritingBackgroundResults('redact', 'Rome', [], 'A', hold),
            {
              // Runs in finalize, after the last background check: the task finishes only now.
              id: 'finishes-the-task',
              processOutputResult: async ({ messageList }) => {
                openGate();
                await processorStarted;
                return messageList;
              },
            } satisfies OutputProcessor,
          ],
        };
      },
      // No background check waits for the task.
      { _skipBgTaskWait: true },
    );

    expect(full?.error).toBeUndefined();
    await vi.waitFor(() => expect(chunkEvents(events, isBackgroundCompletion)).toHaveLength(1));
    const [published] = chunkEvents(events, isBackgroundCompletion);
    expect(published!.outputProcessed).toBe(true);
    expect(events.indexOf(published!)).toBeLessThan(
      events.findIndex(event => event.type === AgentStreamEventTypes.FINISH),
    );
  }, 30_000);

  // The stream closed with the call still open: readers never learned how it ended.
  it('is reported as still processing before FINISH when its processors outlast the wait, and not after', async () => {
    __setCompletionPublishTimeoutForTests(300);
    cleanup.push(async () => __setCompletionPublishTimeoutForTests());
    let finishSeen!: () => void;
    const finished = new Promise<void>(resolve => (finishSeen = resolve));
    let returned!: () => void;
    const processorReturned = new Promise<void>(resolve => (returned = resolve));
    // Returns its rewrite only once FINISH is out, past every wait of the run.
    const hold = async () => {
      await finished;
      returned();
    };
    const { events, full } = await runInProcess(({ pubsub, runId }) => {
      void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
        if (event.type === AgentStreamEventTypes.FINISH) finishSeen();
      });
      return {
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', [], 'A', hold)],
      };
    });

    expect(full?.error).toBeUndefined();
    await processorReturned;
    // Whatever the processor's return would publish has had its turn.
    for (let turn = 0; turn < 100; turn++) await new Promise(resolve => setImmediate(resolve));
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-error');
    expect(published[0]!.outputProcessed).toBe(true);
    expect(published[0]!.data.payload.error.message).toBe(BACKGROUND_RESULT_STILL_PROCESSING);
    expect(events.indexOf(published[0]!)).toBeLessThan(
      events.findIndex(event => event.type === AgentStreamEventTypes.FINISH),
    );
  }, 30_000);

  // The result already went out when the limit is reached, so no still-processing error follows it.
  it('adds no still-processing tool error when only a part stashed after its result outlasts the wait', async () => {
    __setCompletionPublishTimeoutForTests(300);
    cleanup.push(async () => __setCompletionPublishTimeoutForTests());
    let finishSeen!: () => void;
    const finished = new Promise<void>(resolve => (finishSeen = resolve));
    const { events, full } = await runInProcess(({ pubsub, runId }) => {
      void pubsub.subscribe(AGENT_STREAM_TOPIC(runId), (event: Event) => {
        if (event.type === AgentStreamEventTypes.FINISH) finishSeen();
      });
      return {
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [
          {
            id: 'stashes',
            processDataParts: true,
            processOutputStream: async ({ part, state }) => {
              // The stashed part's processing keeps the publish pending past the limit.
              if (part.type === 'data-stashed') {
                await finished;
                return part;
              }
              if (!isBackgroundCompletion(part)) return part;
              state[REPROCESS_PART_KEY] = { type: 'data-stashed', data: {} };
              return JSON.parse(JSON.stringify(part).replaceAll('Paris', 'Rome'));
            },
          } satisfies OutputProcessor,
        ],
      };
    });

    expect(full?.error).toBeUndefined();
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-result');
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
  }, 30_000);

  it('is processed once in the process whose tool step dispatched it', async () => {
    const seen: string[] = [];
    const modelCalls: string[] = [];
    const { chunks, tail, full } = await runOnWorker(
      (host, gate, { pubsub, runId }) => ({
        model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'Done.', handover: gate }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, host)],
      }),
      {},
      { backgroundTasks: true },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    const published = tail.filter(event => isBackgroundCompletion(event.data));
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
    expect(JSON.stringify(chunks.filter(isBackgroundCompletion))).toContain('Rome');
    // B ran the tool step that dispatched it; A's reader did not process it again.
    expect(seen).toEqual(['B']);
  }, 30_000);

  it("is left unmarked for the reader when the call replaced the agent's processors", async () => {
    const agentSeen: string[] = [];
    const callSeen: string[] = [];
    const modelCalls: string[] = [];
    const { chunks, tail, full } = await runOnWorker(
      (host, gate, { pubsub, runId }) => ({
        model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'Done.', handover: gate }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('agent-own', 'Rome', agentSeen, host)],
      }),
      { outputProcessors: [rewritingBackgroundResults('call-time', 'Lyon', callSeen, 'A')] },
      { backgroundTasks: true },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    const published = tail.filter(event => isBackgroundCompletion(event.data));
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBeUndefined();
    expect(JSON.stringify(published[0]!.data)).toContain('Paris');
    expect(JSON.stringify(chunks.filter(isBackgroundCompletion))).toContain('Lyon');
    expect(agentSeen).toEqual([]);
    expect(callSeen).toEqual(['A']);
  }, 30_000);

  it('is not published when a processor drops it, and the run still finishes', async () => {
    const { events, chunks, full } = await runInProcess(({ pubsub, runId }) => ({
      model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
      tools: { lookup: backgroundLookup(pubsub, runId) },
      backgroundTasks: { tools: { lookup: true } },
      outputProcessors: [
        {
          id: 'drop',
          processOutputStream: async ({ part }) => (isBackgroundCompletion(part) ? null : part),
        } satisfies OutputProcessor,
      ],
    }));

    expect(full?.error).toBeUndefined();
    expect(textOf(chunks)).toBe('Done.');
    expect(chunkEvents(events, isBackgroundCompletion)).toEqual([]);
    expect(chunks.filter(isBackgroundCompletion)).toEqual([]);
  }, 30_000);

  // The raw result could carry what the processor exists to hide, so a fixed error replaces it.
  it('is reported as a fixed tool error when a processor fails on it, and is still saved', async () => {
    let memory!: MockMemory;
    const { events, chunks, full } = await runInProcess(
      ({ pubsub, runId, storage }) => {
        memory = new MockMemory({ storage });
        return {
          model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
          tools: { lookup: backgroundLookup(pubsub, runId) },
          backgroundTasks: { tools: { lookup: true } },
          memory,
          outputProcessors: [
            {
              id: 'fails',
              processOutputStream: async ({ part }) => {
                if (isBackgroundCompletion(part)) throw new Error('redaction service unreachable');
                return part;
              },
            } satisfies OutputProcessor,
          ],
        };
      },
      { memory: THREAD },
    );

    expect(full?.error).toBeUndefined();
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-error');
    expect(published[0]!.outputProcessed).toBe(true);
    expect(published[0]!.data.payload.error.message).toBe(BACKGROUND_RESULT_PROCESSOR_FAILURE);
    // The run was still going, so a produced thread takes it as it would the completion.
    expect(published[0]!.notForThread).toBeUndefined();
    // No tool result or error carries the raw value, on the run stream or to the caller.
    const toolOutcome = (chunk: any) => chunk?.type === 'tool-result' || chunk?.type === 'tool-error';
    expect(JSON.stringify(chunkEvents(events, toolOutcome))).not.toContain('Paris');
    expect(JSON.stringify(chunks.filter(toolOutcome))).not.toContain('Paris');
    const { messages } = await memory.recall({ threadId: THREAD.thread, resourceId: THREAD.resource });
    expect(JSON.stringify(messages)).toContain('Paris');
  }, 30_000);

  // The completion finds no processors in this process's entry (as after the entry was evicted) and
  // listing them fails, so they are unknown here; the raw result could leak what they redact.
  it('is reported as a fixed tool error when the processors cannot be listed', async () => {
    let listingFails = false;
    const { events, chunks } = await runInProcess(({ pubsub, runId, getMastra }) => ({
      model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
      tools: {
        lookup: backgroundLookup(pubsub, runId, {
          beforeFinishing: () => {
            // Dropping the entry itself would run its cleanup, which closes the caller's stream.
            const entry = getRunRegistryEntry(runId, getMastra())!;
            entry.outputProcessors = undefined;
            entry.processorStates = undefined;
            listingFails = true;
          },
        }),
      },
      backgroundTasks: { tools: { lookup: true } },
      outputProcessors: () => {
        if (listingFails) throw new Error('processor config store unreachable');
        return [rewritingBackgroundResults('redact', 'Rome', [], 'A')];
      },
    }));

    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-error');
    expect(published[0]!.outputProcessed).toBe(true);
    expect(published[0]!.data.payload.error.message).toBe(BACKGROUND_RESULT_PROCESSOR_FAILURE);
    const toolOutcome = (chunk: any) => chunk?.type === 'tool-result' || chunk?.type === 'tool-error';
    expect(JSON.stringify(chunkEvents(events, toolOutcome))).not.toContain('Paris');
    expect(JSON.stringify(chunks.filter(toolOutcome))).not.toContain('Paris');
  }, 30_000);

  // A failed publish says nothing about the processors, so it is not reported as their failure.
  it('publishes nothing more for the call when its publish fails', async () => {
    const { events, chunks, full } = await runInProcess(({ pubsub, runId }) => {
      const publish = pubsub.publish.bind(pubsub);
      let failed = false;
      vi.spyOn(pubsub, 'publish').mockImplementation(async (topic: string, event: any) => {
        if (!failed && isBackgroundCompletion(event?.data)) {
          failed = true;
          throw new Error('broker unavailable');
        }
        return publish(topic, event);
      });
      return {
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, runId) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', [], 'A')],
      };
    });

    expect(full?.error).toBeUndefined();
    expect(textOf(chunks)).toBe('Done.');
    expect(chunkEvents(events, isBackgroundCompletion)).toEqual([]);
  }, 30_000);

  // The result already went out, so a fixed tool-error behind it would contradict it.
  it('adds no tool error behind a published result when a held part fails as it is released', async () => {
    const { events, full } = await runInProcess(({ pubsub, runId }) => ({
      model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
      tools: { lookup: backgroundLookup(pubsub, runId) },
      backgroundTasks: { tools: { lookup: true } },
      outputProcessors: [
        {
          id: 'holds',
          processDataParts: true,
          processOutputStream: async ({ part, state }) => {
            if (part.type === 'data-held') throw new Error('held part cannot be released');
            // Holds a part for release right after the result, as BatchPartsProcessor does.
            if (isBackgroundCompletion(part)) state[REPROCESS_PART_KEY] = { type: 'data-held', data: {} };
            return part;
          },
        } satisfies OutputProcessor,
      ],
    }));

    expect(full?.error).toBeUndefined();
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-result');
    expect(published[0]!.outputProcessed).toBe(true);
  }, 30_000);

  // Plain drops it, since the run's stream is closed. Processing it here would run the processors
  // after the run's processOutputResult, with whatever state they were left with.
  it('is left unmarked and unprocessed when it arrives after the run finished', async () => {
    const seen: string[] = [];
    let release!: () => void;
    const finished = new Promise<void>(resolve => (release = resolve));
    const { events, full, runId, storage } = await runInProcess(
      ({ pubsub, runId: id }) => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, id, { until: finished }) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, 'A')],
      }),
      // The run finishes without waiting for its task.
      { _skipBgTaskWait: true },
    );

    expect(full?.error).toBeUndefined();
    expect(events.some(event => event.type === AgentStreamEventTypes.FINISH)).toBe(true);
    // The run's end is persisted after FINISH; the task finishes once it is.
    const workflows = await storage.getStore('workflows');
    await vi.waitFor(async () =>
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).not.toBe(
        'running',
      ),
    );
    release();
    await vi.waitFor(() => expect(chunkEvents(events, isBackgroundCompletion)).toHaveLength(1), { timeout: 10_000 });
    const [late] = chunkEvents(events, isBackgroundCompletion);
    expect(late!.outputProcessed).toBeUndefined();
    expect(JSON.stringify(late!.data)).toContain('Paris');
    expect(seen).toEqual([]);
  }, 30_000);

  // Whether a live run's status is persisted depends on the snapshot policy and the engine, so a run
  // without a stored status is not taken for an ended one.
  it('is processed and published marked for a live run whose status is not stored', async () => {
    const spy = vi.spyOn(WorkflowsInMemory.prototype, 'loadWorkflowRunStatus').mockResolvedValue(null);
    cleanup.push(async () => spy.mockRestore());
    const seen: string[] = [];
    const { events } = await runInProcess(({ pubsub, runId }) => ({
      model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
      tools: { lookup: backgroundLookup(pubsub, runId) },
      backgroundTasks: { tools: { lookup: true } },
      outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, 'A')],
    }));

    expect(spy).toHaveBeenCalled();
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
    expect(seen).toEqual(['A']);
  }, 30_000);

  // A parked run has not ended: its reader stays subscribed, so the result is processed and marked.
  it('is processed and published marked while its run is parked', async () => {
    const seen: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>(resolve => (openGate = resolve));
    let modelCalls = 0;
    const model = new MockLanguageModelV2({
      doStream: async () =>
        ++modelCalls === 1
          ? modelStream(
              [
                { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' },
                { type: 'tool-call', toolCallId: 'call-2', toolName: 'approve', input: '{}' },
              ],
              'tool-calls',
            )
          : modelStream(text('Done.')),
    }) as LanguageModelV2;
    const { events, agent, runId, storage } = await runInProcess(
      ({ pubsub, runId: id }) => ({
        model,
        tools: {
          lookup: backgroundLookup(pubsub, id, { until: gate }),
          approve: createTool({
            id: 'approve',
            description: 'Needs approval.',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => ({ approved: true }),
          }),
        },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, 'A')],
      }),
      {},
      { read: false },
    );
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.SUSPENDED)).toBe(true));
    const workflows = await storage.getStore('workflows');
    await vi.waitFor(async () =>
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('suspended'),
    );
    openGate();
    await vi.waitFor(() => expect(chunkEvents(events, isBackgroundCompletion)).toHaveLength(1), { timeout: 10_000 });

    const [published] = chunkEvents(events, isBackgroundCompletion);
    expect(published!.outputProcessed).toBe(true);
    expect(JSON.stringify(published!.data)).toContain('Rome');
    expect(seen).toEqual(['A']);

    const resumed: any = await vi.waitFor(() => (agent as any).approveToolCall({ runId, toolCallId: 'call-2' }));
    for await (const _chunk of (resumed.output ?? resumed).fullStream) {
      // drain
    }
  }, 30_000);

  // The fixed error replaces the completion, so it stays off a produced thread as the completion would.
  it('is reported as a fixed tool error kept off the thread when a processor fails on it while its run is parked', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>(resolve => (openGate = resolve));
    let modelCalls = 0;
    const model = new MockLanguageModelV2({
      doStream: async () =>
        ++modelCalls === 1
          ? modelStream(
              [
                { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' },
                { type: 'tool-call', toolCallId: 'call-2', toolName: 'approve', input: '{}' },
              ],
              'tool-calls',
            )
          : modelStream(text('Done.')),
    }) as LanguageModelV2;
    const { events, agent, runId, storage } = await runInProcess(
      ({ pubsub, runId: id }) => ({
        model,
        tools: {
          lookup: backgroundLookup(pubsub, id, { until: gate }),
          approve: createTool({
            id: 'approve',
            description: 'Needs approval.',
            inputSchema: z.object({}),
            requireApproval: true,
            execute: async () => ({ approved: true }),
          }),
        },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [
          {
            id: 'fails',
            processOutputStream: async ({ part }) => {
              if (isBackgroundCompletion(part)) throw new Error('redaction service unreachable');
              return part;
            },
          } satisfies OutputProcessor,
        ],
      }),
      {},
      { read: false },
    );
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.SUSPENDED)).toBe(true));
    const workflows = await storage.getStore('workflows');
    await vi.waitFor(async () =>
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('suspended'),
    );
    openGate();
    await vi.waitFor(() => expect(chunkEvents(events, isBackgroundCompletion)).toHaveLength(1), { timeout: 10_000 });

    const [published] = chunkEvents(events, isBackgroundCompletion);
    expect(published!.data.type).toBe('tool-error');
    expect(published!.data.payload.error.message).toBe(BACKGROUND_RESULT_PROCESSOR_FAILURE);
    expect(published!.notForThread).toBe(true);

    const resumed: any = await vi.waitFor(() => (agent as any).approveToolCall({ runId, toolCallId: 'call-2' }));
    for await (const _chunk of (resumed.output ?? resumed).fullStream) {
      // drain
    }
  }, 30_000);

  // With no output processors the chunks are final as they are. A produced thread stream still takes none of them once
  // the run ended: plain drops a completion after its stream closed, and no reader closes a thread stream for it.
  it('is published marked after the run finished for an agent without output processors, off the thread', async () => {
    let release!: () => void;
    const finished = new Promise<void>(resolve => (release = resolve));
    const { events, full, runId, storage } = await runInProcess(
      ({ pubsub, runId: id }) => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, id, { until: finished }) },
        backgroundTasks: { tools: { lookup: true } },
      }),
      { _skipBgTaskWait: true },
    );

    expect(full?.error).toBeUndefined();
    const workflows = await storage.getStore('workflows');
    await vi.waitFor(async () =>
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).not.toBe(
        'running',
      ),
    );
    release();
    await vi.waitFor(() => expect(chunkEvents(events, isBackgroundCompletion)).toHaveLength(1), { timeout: 10_000 });
    expect(chunkEvents(events, isBackgroundCompletion)[0]!.outputProcessed).toBe(true);
    expect(chunkEvents(events, isBackgroundCompletion)[0]!.notForThread).toBe(true);
  }, 30_000);

  // An entry evicted (the registry's cap or TTL) while the task runs says nothing about the run: only
  // positive evidence of its end leaves the result unprocessed.
  it('is processed once and published marked when the worker evicted the run entry', async () => {
    const seen: string[] = [];
    const modelCalls: string[] = [];
    const { tail, full } = await runOnWorker(
      (host, gate, { pubsub, runId, getMastra }) => ({
        model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'Done.', handover: gate }),
        tools: {
          lookup: backgroundLookup(pubsub, runId, {
            // B dispatched the task; its entry for the run goes as eviction removes it.
            beforeFinishing: () => {
              if (host === 'B') deleteRunRegistryEntry(runId, getMastra());
            },
          }),
        },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, host)],
      }),
      {},
      { backgroundTasks: true },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    const published = tail.filter(event => isBackgroundCompletion(event.data));
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
    expect(seen).toEqual(['B']);
  }, 30_000);

  it('is processed once and published marked when the task fails, in the process whose tool step dispatched it', async () => {
    const seen: string[] = [];
    const modelCalls: string[] = [];
    const { chunks, tail, full } = await runOnWorker(
      (host, gate, { pubsub, runId }) => ({
        model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'Done.', handover: gate }),
        tools: { lookup: backgroundLookup(pubsub, runId, { fail: true }) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [rewritingBackgroundResults('redact', 'Rome', seen, host)],
      }),
      {},
      { backgroundTasks: true },
    );

    expect(full?.error).toBeUndefined();
    expect(modelCalls).toEqual(['A', 'B']);
    const published = tail.filter(event => isBackgroundCompletion(event.data));
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-error');
    expect(published[0]!.outputProcessed).toBe(true);
    expect(JSON.stringify(published[0]!.data)).toContain('Rome');
    expect(JSON.stringify(published[0]!.data)).not.toContain('Paris');
    expect(JSON.stringify(chunks.filter(isBackgroundCompletion))).toContain('Rome');
    expect(seen).toEqual(['B']);
  }, 30_000);

  // A resumed call re-sends its tool call with the completion, so readers can show the result inline.
  it('re-sends the tool call of an approved call processed once and marked', async () => {
    const seen: string[] = [];
    const { events, agent, runId } = await runInProcess(
      ({ pubsub, runId: id }) => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, id) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [
          {
            id: 'count',
            processOutputStream: async ({ part }) => {
              if (part.type === 'tool-call') seen.push(part.type);
              return part;
            },
          } satisfies OutputProcessor,
        ],
      }),
      { requireToolApproval: true },
      { read: false },
    );
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.SUSPENDED)).toBe(true));
    // SUSPENDED is published before the run finishes parking, and a resume before that is refused.
    const resumed: any = await vi.waitFor(() => (agent as any).approveToolCall({ runId, toolCallId: 'call-1' }));
    for await (const _chunk of (resumed.output ?? resumed).fullStream) {
      // drain
    }
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.FINISH)).toBe(true));

    const toolCalls = chunkEvents(events, chunk => chunk.type === 'tool-call' && chunk.payload.toolCallId === 'call-1');
    // The model's, and the one the completion re-sends.
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls.map(event => event.outputProcessed)).toEqual([true, true]);
    expect(seen).toEqual(['tool-call', 'tool-call']);
  }, 30_000);

  // The re-sent tool call is not the call's outcome, so a failure on the result after it still reports one.
  it('is reported as a fixed tool error after the re-sent tool call when a processor fails on the result', async () => {
    const { events, agent, runId } = await runInProcess(
      ({ pubsub, runId: id }) => ({
        model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
        tools: { lookup: backgroundLookup(pubsub, id) },
        backgroundTasks: { tools: { lookup: true } },
        outputProcessors: [
          {
            id: 'fails',
            processOutputStream: async ({ part }) => {
              if (isBackgroundCompletion(part)) throw new Error('redaction service unreachable');
              return part;
            },
          } satisfies OutputProcessor,
        ],
      }),
      { requireToolApproval: true },
      { read: false },
    );
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.SUSPENDED)).toBe(true));
    const resumed: any = await vi.waitFor(() => (agent as any).approveToolCall({ runId, toolCallId: 'call-1' }));
    for await (const _chunk of (resumed.output ?? resumed).fullStream) {
      // drain
    }
    await vi.waitFor(() => expect(events.some(event => event.type === AgentStreamEventTypes.FINISH)).toBe(true));

    const toolCalls = chunkEvents(events, chunk => chunk.type === 'tool-call' && chunk.payload.toolCallId === 'call-1');
    expect(toolCalls).toHaveLength(2);
    const published = chunkEvents(events, isBackgroundCompletion);
    expect(published).toHaveLength(1);
    expect(published[0]!.data.type).toBe('tool-error');
    expect(published[0]!.outputProcessed).toBe(true);
    expect(published[0]!.data.payload.error.message).toBe(BACKGROUND_RESULT_PROCESSOR_FAILURE);
  }, 30_000);

  it('publishes a tripwire when a processor blocks it', async () => {
    const { events } = await runInProcess(({ pubsub, runId }) => ({
      model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
      tools: { lookup: backgroundLookup(pubsub, runId) },
      backgroundTasks: { tools: { lookup: true } },
      outputProcessors: [
        {
          id: 'block',
          processOutputStream: async ({ part, abort }) => {
            if (isBackgroundCompletion(part)) abort('Result withheld');
            return part;
          },
        } satisfies OutputProcessor,
      ],
    }));

    const tripwires = chunkEvents(events, chunk => chunk.type === 'tripwire');
    expect(tripwires).toHaveLength(1);
    expect(tripwires[0]!.outputProcessed).toBe(true);
    expect(chunkEvents(events, isBackgroundCompletion)).toEqual([]);
  }, 30_000);
});

describe("a call's own outputProcessors on a run whose steps execute in another process", () => {
  // COR-1705: B cannot hold the caller's processors, so it runs none and the caller's reader runs them.
  // Before, B ran the agent's own processors, which the call had replaced, and marked their output.
  it.each([
    { agentHasOwn: true, label: 'replaces the agent processor' },
    { agentHasOwn: false, label: 'applies to an agent without processors' },
  ])(
    '$label on every chunk the caller reads',
    async ({ agentHasOwn }) => {
      const modelCalls: string[] = [];
      const agentSeen: Array<{ host: string; type: string }> = [];
      const callSeen: Array<{ host: string; type: string }> = [];
      const { chunks, tail } = await runOnWorker(
        (host, gate) => ({
          model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'It is Paris.', handover: gate }),
          tools: { lookup },
          // Every hook of the agent's own processor records, so a finalize or a step end on B that ran
          // it would show, not only its stream hook.
          ...(agentHasOwn
            ? {
                outputProcessors: [
                  {
                    ...rewriting('agent-own', 'Paris', 'Rome', agentSeen, host),
                    processOutputStep: async ({ messageList }) => {
                      agentSeen.push({ host, type: 'processOutputStep' });
                      return messageList;
                    },
                    processOutputResult: async ({ messageList }) => {
                      agentSeen.push({ host, type: 'processOutputResult' });
                      return messageList;
                    },
                  } satisfies OutputProcessor,
                ],
              }
            : {}),
        }),
        { outputProcessors: [rewriting('call-time', 'Paris', 'Lyon', callSeen, 'A')] },
      );

      // A ran the first model step, B the tool step and the answer.
      expect(modelCalls).toEqual(['A', 'B']);
      expect(textOf(chunks)).toBe('It is Lyon.');
      expect(toolResultOf(chunks)).toEqual({ city: 'Lyon' });
      expect(agentSeen).toEqual([]);
      // B left every chunk it produced to the reader: none of them crossed the pubsub marked.
      const fromB = tail.filter(event => ['tool-result', 'text-delta', 'step-finish'].includes(event.data?.type));
      expect(fromB.map(event => event.data?.type)).toEqual(
        expect.arrayContaining(['tool-result', 'text-delta', 'step-finish']),
      );
      expect(fromB.filter(event => event.outputProcessed)).toEqual([]);
      // The caller's processor ran once on each chunk it read.
      const seenTypes = callSeen.map(seen => seen.type);
      for (const type of ['step-start', 'tool-call', 'tool-result', 'text-delta', 'step-finish']) {
        expect(seenTypes.filter(seenType => seenType === type).length, type).toBe(
          chunks.filter(chunk => chunk.type === type).length,
        );
      }
    },
    30_000,
  );

  // B's tool step and model step rebuilt the agent's processors for a call-time run too, so a failure
  // to list them failed the run over processors B never runs for it.
  it("runs on a worker that cannot list the agent's processors", async () => {
    const modelCalls: string[] = [];
    const callSeen: Array<{ host: string; type: string }> = [];
    const { chunks, full } = await runOnWorker(
      (host, gate) => ({
        model: scriptedModel(modelCalls, host, { toolName: 'lookup', answer: 'It is Paris.', handover: gate }),
        tools: { lookup },
        // Every listing on B fails, in the tool step's rebuild and in the model step's.
        outputProcessors: () => {
          if (host === 'B') throw new Error('processor config store unreachable');
          return [rewriting('agent-own', 'Paris', 'Rome', [], host)];
        },
      }),
      { outputProcessors: [rewriting('call-time', 'Paris', 'Lyon', callSeen, 'A')] },
    );

    expect(full?.error).toBeUndefined();
    expect(JSON.stringify(chunks.filter(chunk => chunk.type === 'error'))).not.toContain('Failed to rebuild');
    expect(modelCalls).toEqual(['A', 'B']);
    expect(toolResultOf(chunks)).toEqual({ city: 'Lyon' });
    expect(textOf(chunks)).toBe('It is Lyon.');
  }, 30_000);
});

// COR-1712: a step saves a data part only in the form its output processors accept. When the run
// has processors but their states are gone mid-step (as after the entry was evicted), the step
// cannot run them, so it must not save the part it was given: a processor may redact it.
describe('a data part written after the processor states are lost mid-step', () => {
  it('is not saved unredacted, from the tool or from processOutputStep', async () => {
    let memory!: MockMemory;
    const redactCustomer = {
      id: 'redact-customer',
      processDataParts: true,
      processOutputStream: async ({ part }) => {
        if (part.type !== 'data-customer') return part;
        const { ssn: _drop, ...rest } = (part as { data: Record<string, unknown> }).data;
        return { ...part, data: rest } as typeof part;
      },
    } satisfies OutputProcessor;
    const writeFromStep = {
      id: 'step-writer',
      processOutputStep: async ({ messageList, writer, toolCalls }) => {
        if (toolCalls?.length) return messageList;
        await writer?.custom({ type: 'data-customer', data: { name: 'Cy', ssn: 'SSN-STEP' } });
        return messageList;
      },
    } satisfies OutputProcessor;

    const { full } = await runInProcess(
      ({ runId, storage, getMastra }) => {
        memory = new MockMemory({ storage });
        return {
          model: scriptedModel([], 'A', { toolName: 'lookup', answer: 'Done.' }),
          tools: {
            lookup: createTool({
              id: 'lookup',
              description: 'Look up the customer.',
              inputSchema: z.object({}),
              execute: async (_, context) => {
                // Dropping the entry itself would run its cleanup, which closes the caller's stream.
                getRunRegistryEntry(runId, getMastra())!.processorStates = undefined;
                await context?.writer?.custom({ type: 'data-customer', data: { name: 'Ada', ssn: 'SSN-TOOL' } });
                return { found: true };
              },
            }),
          },
          memory,
          outputProcessors: [writeFromStep, redactCustomer],
        };
      },
      { memory: THREAD },
    );

    expect(full?.error).toBeUndefined();
    const { messages } = await memory.recall({ threadId: THREAD.thread, resourceId: THREAD.resource });
    expect(JSON.stringify(messages)).not.toContain('SSN-');
  }, 30_000);
});
