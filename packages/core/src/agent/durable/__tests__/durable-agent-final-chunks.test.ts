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
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { OutputProcessor } from '../../../processors';
import { InMemoryStore } from '../../../storage/mock';
import type { ChunkType } from '../../../stream/types';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentStreamEvent } from '../../streams/types';
import type { AgentConfig } from '../../types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../constants';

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
 * @param build - The agent's config on each instance; `storage` is shared, for memory
 * @param streamOptions - Options of the call that starts the run on A
 * @param before - Runs on A's agent before the run starts (an objective to judge)
 * @param until - When given, the run is read until this holds instead of until its stream ends, for a
 * run that parks (its stream stays open on suspend)
 */
async function runOnWorker(
  build: (
    host: string,
    gate: Handover,
    ctx: { storage: InMemoryStore },
  ) => Omit<AgentConfig<any, any, any, any>, 'id' | 'name' | 'instructions'>,
  streamOptions: Record<string, unknown> = {},
  {
    before,
    until,
  }: {
    before?: (agent: any) => Promise<void>;
    until?: (tail: AgentStreamEvent<any>[], chunks: ChunkType<any>[]) => boolean;
  } = {},
) {
  const storage = new InMemoryStore();
  const pubsub = new JsonEventEmitterPubSub();
  // One server cache for both, as a deployment shares one. Per-process caches number the run log
  // separately, so a reader drops a frame the other process numbered lower (the COR-1630
  // misconfiguration Mastra warns about at startup).
  const cache = new InMemoryServerCache();
  const gate = handover();
  const instance = (host: string) => {
    const agent = new Agent({
      id: 'final-chunks-agent',
      name: 'Final Chunks Agent',
      instructions: 'Answer.',
      ...build(host, gate, { storage }),
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({ agents: { 'final-chunks-agent': agent }, storage, pubsub, cache, logger: false });
    cleanup.push(() => mastra.shutdown());
    return mastra;
  };
  const a = instance('A');
  await a.startWorkers();
  await instance('B').startWorkers();

  const runId = `final-chunks-run-${Math.random().toString(36).slice(2)}`;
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
    return { chunks, full: undefined, tail, agentA, runId };
  }
  await read;
  const full = await output.getFullOutput().catch(error => ({ error, text: undefined }));
  return { chunks, full, tail, agentA, runId };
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
        // step would otherwise go on with a live model and no processors.
        workspace: () => {
          if (host === 'B' && !new Error().stack?.includes('convertTools')) {
            throw new Error('workspace store unreachable');
          }
          return undefined;
        },
        ...(hasProcessor ? { outputProcessors: [rewriting('redact', 'Paris', '[city]', seen, host)] } : {}),
      }));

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

describe('a processor that drops the error a failed step ends with', () => {
  // Plain falls back to the original error chunk when a processor drops or blocks it, so the caller
  // always learns that the step failed. The durable step publishes the same chunk, processed and marked.
  it('cannot hide the failure from readers', async () => {
    const pubsub = new JsonEventEmitterPubSub();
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
          id: 'drop-errors',
          processOutputStream: async ({ part }) => (part.type === 'error' ? null : part),
        } satisfies OutputProcessor,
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
    const published = tail.filter(event => event.data?.type === 'error');
    expect(published).toHaveLength(1);
    expect(published[0]!.outputProcessed).toBe(true);
  }, 30_000);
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

  // The signal must not go out unprocessed for an agent whose processors that process cannot list.
  // goal-core swallows a failed signal write, as plain does, so the goal step goes on; finalize then
  // needs the same processors and fails the run.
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
          ...(agentHasOwn ? { outputProcessors: [rewriting('agent-own', 'Paris', 'Rome', agentSeen, host)] } : {}),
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
});
