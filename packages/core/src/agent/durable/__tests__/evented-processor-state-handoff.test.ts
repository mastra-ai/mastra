/**
 * COR-1727: an evented run's later steps can run on a process that did not start it. A processor's
 * `durableState` keys travel with the run, so the processor continues where the last step left it.
 *
 * Two Mastra instances share one storage and one pubsub. To hand the run to the other process, the
 * one running a model step stops its workers while that step is still running.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { InputProcessor, OutputProcessor } from '../../../processors';
import { TokenLimiter } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

type Process = 'A' | 'B';

const TEXT = 'one two three four five six seven eight nine ten';

/** A TokenLimiter that keeps its count across durable steps, as any processor can by declaring `durableState`. */
class CarriedTokenLimiter extends TokenLimiter {
  readonly durableState = ['currentTokens', 'limitReachedNotified'];
}

/** Each step answers TEXT; every step but the last also calls `note` `notes` times. Each step waits for its gate. */
function model(steps: number, gates: Array<{ entered: () => void; hold: Promise<void> }>, notes: number) {
  let call = 0;
  const llm = new MockLanguageModelV2({
    doStream: async () => {
      const step = ++call;
      gates[step - 1]?.entered();
      await gates[step - 1]?.hold;
      const parts: LanguageModelV2StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `r-${step}`, modelId: 'mock', timestamp: new Date(0) },
        { type: 'text-start', id: `t-${step}` },
        { type: 'text-delta', id: `t-${step}`, delta: TEXT },
        { type: 'text-end', id: `t-${step}` },
        ...(step < steps
          ? Array.from({ length: notes }, (_, index) => ({
              type: 'tool-call' as const,
              toolCallId: `call-${step}-${index}`,
              toolName: 'note',
              input: JSON.stringify({ text: 'hi' }),
            }))
          : []),
        {
          type: 'finish',
          finishReason: step < steps ? 'tool-calls' : 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ];
      return { stream: convertArrayToReadableStream(parts), rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  });
  return { llm: llm as unknown as LanguageModelV2, calls: () => call };
}

describe("a processor's durableState on an evented run whose steps run on several processes", () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
  });

  /**
   * Runs `hosts.length` model steps; model step n runs on `hosts[n - 1]`. The steps that follow the
   * last model step run on `finishOn`. Each model step but the last calls `note` `notes` times, and those
   * calls return only once all of them have started.
   */
  async function run({
    hosts,
    finishOn = hosts.at(-1)!,
    notes = 1,
    inputProcessors = () => [],
    outputProcessors = () => [],
    callOutputProcessors,
  }: {
    hosts: Process[];
    finishOn?: Process;
    notes?: number;
    inputProcessors?: (process: Process) => InputProcessor[];
    outputProcessors?: (process: Process) => OutputProcessor[];
    /** Passed to `stream()`, so only process A, which starts the run, holds them. */
    callOutputProcessors?: OutputProcessor[];
  }) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    // Processes that run one evented run's steps share its run log, as Mastra requires of them.
    const cache = new InMemoryServerCache();
    const gates = hosts.map(() => {
      const gate = {} as { entered: () => void; started: Promise<void>; release: () => void; hold: Promise<void> };
      gate.started = new Promise<void>(resolve => (gate.entered = resolve));
      gate.hold = new Promise<void>(resolve => (gate.release = resolve));
      return gate;
    });
    const { llm, calls } = model(hosts.length, gates, notes);
    let notesStarted = 0;
    let allNotesStarted!: () => void;
    const together = new Promise<void>(resolve => (allNotesStarted = resolve));
    const instance = (process: Process) => {
      const agent = new Agent({
        id: 'limited-agent',
        name: 'Limited agent',
        instructions: 'Take a note.',
        model: llm,
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }) => {
              if (++notesStarted >= notes) allNotesStarted();
              await together;
              return { noted: text };
            },
          }),
        },
        inputProcessors: inputProcessors(process),
        outputProcessors: outputProcessors(process),
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({ agents: { 'limited-agent': agent }, storage, pubsub, cache, logger: false });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const processes = { A: instance('A'), B: instance('B') };
    await processes.A.startWorkers();

    const output = await processes.A.getAgent('limited-agent').stream('Take a note.', {
      maxSteps: hosts.length,
      ...(callOutputProcessors ? { outputProcessors: callOutputProcessors } : {}),
    });
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })();

    // While model step n runs, start the next step's process and stop this one, so the next step runs there.
    const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
    for (const [index, host] of hosts.entries()) {
      await gates[index]!.started;
      const next = hosts[index + 1] ?? finishOn;
      if (next !== host) {
        await processes[next].startWorkers();
        unsubscribe.mockClear();
        const stopped = processes[host].stopWorkers({ drainTimeout: 10_000 });
        await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
        gates[index]!.release();
        await stopped;
      } else {
        gates[index]!.release();
      }
    }
    await read;
    return { chunks, modelCalls: calls() };
  }

  it.each([
    { where: 'on one process', hosts: ['A', 'A'] as Process[] },
    { where: 'on another process', hosts: ['A', 'B'] as Process[] },
  ])("counts TokenLimiter's limit across the run's steps $where", async ({ hosts }) => {
    // Ten tokens a step: the first step's text fits under the limit, the second's does not.
    const result = await run({ hosts, outputProcessors: () => [new CarriedTokenLimiter({ limit: 15 })] });

    expect(result.modelCalls).toBe(2);
    expect(result.chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([TEXT]);
    expect(result.chunks.filter(chunk => chunk.type === 'data-token-limit-reached')).toHaveLength(1);
  });

  it.each([
    { where: 'on one process', hosts: ['A', 'A', 'A'] as Process[] },
    { where: 'when another process runs a step in between', hosts: ['A', 'B', 'A'] as Process[] },
    {
      // The agent's input TokenLimiter has the same id, so the two share one state.
      where: 'when another process runs a step in between and the agent limits its input too',
      hosts: ['A', 'B', 'A'] as Process[],
      inputProcessors: () => [new CarriedTokenLimiter({ limit: 100_000 })],
    },
  ])("counts a TokenLimiter passed to stream() across the run's steps $where", async ({ hosts, inputProcessors }) => {
    // Ten tokens a step: the first two steps' text fits under the limit, the third's does not.
    const result = await run({
      hosts,
      inputProcessors,
      callOutputProcessors: [new CarriedTokenLimiter({ limit: 25 })],
    });

    expect(result.modelCalls).toBe(3);
    expect(result.chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([
      TEXT,
      TEXT,
    ]);
    expect(result.chunks.filter(chunk => chunk.type === 'data-token-limit-reached')).toHaveLength(1);
  });

  it('carries the state of an input processor that only takes part in the model request', async () => {
    const log: string[] = [];
    const requests = (process: Process): InputProcessor => ({
      id: 'request-counter',
      durableState: ['requests'],
      processLLMRequest: async ({ state }) => {
        state.requests = ((state.requests as number | undefined) ?? 0) + 1;
        log.push(`request:${state.requests}@${process}`);
      },
    });

    const result = await run({ hosts: ['A', 'B'], inputProcessors: process => [requests(process)] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['request:1@A', 'request:2@B']);
  });

  it('carries the keys of every processor that shares an id', async () => {
    const log: string[] = [];
    const requests = (process: Process): InputProcessor => ({
      id: 'counter',
      durableState: ['requests'],
      processLLMRequest: async ({ state }) => {
        state.requests = ((state.requests as number | undefined) ?? 0) + 1;
        log.push(`request:${state.requests}@${process}`);
      },
    });
    const answers = (process: Process): OutputProcessor => ({
      id: 'counter',
      durableState: ['answers'],
      processOutputStream: async ({ part, state }) => {
        if (part.type === 'text-delta') {
          state.answers = ((state.answers as number | undefined) ?? 0) + 1;
          log.push(`answer:${state.answers}@${process}`);
        }
        return part;
      },
    });

    const result = await run({
      hosts: ['A', 'B'],
      inputProcessors: process => [requests(process)],
      outputProcessors: process => [answers(process)],
    });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['request:1@A', 'answer:1@A', 'request:2@B', 'answer:2@B']);
  });

  it('gives a process that ran an earlier step the carried state, not its own copy', async () => {
    const log: string[] = [];
    // Counts the answers it sees; stream counts carry, and the final count is read at the end.
    const counter = (process: Process): OutputProcessor => ({
      id: 'answer-counter',
      durableState: ['answers'],
      processOutputStream: async ({ part, state }) => {
        if (part.type === 'text-delta') {
          state.answers = ((state.answers as number | undefined) ?? 0) + 1;
          log.push(`step:${state.answers}@${process}`);
        }
        return part;
      },
      processOutputResult: async ({ messages, state }) => {
        log.push(`result:${state.answers}@${process}`);
        return messages;
      },
    });

    // A runs the first step, B the second; A runs what follows, with step 1's count still in memory.
    const result = await run({ hosts: ['A', 'B'], finishOn: 'A', outputProcessors: process => [counter(process)] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['step:1@A', 'step:2@B', 'result:2@A']);
  });

  it.each([
    { where: 'on one process', hosts: ['A', 'A'] as Process[], expected: ['step:1', 'tool:1', 'chunk:99', 'step:2'] },
    {
      where: 'when another process ran the last model step',
      hosts: ['A', 'B', 'A'] as Process[],
      // B holds no copy of the conversation, so the first call's tool-result hook doesn't run there.
      expected: ['step:1', 'chunk:1', 'step:2', 'tool:2', 'chunk:99', 'step:3'],
    },
  ])(
    "gives a tool call's processors the last model step's values and doesn't carry their edits $where",
    async ({ hosts, expected }) => {
      const log: string[] = [];
      // Keeps its count in a nested object, which the tool-result hook reads and then edits in place.
      // The tool result's chunk comes after the hook, in the same step.
      const counter = (): OutputProcessor => ({
        id: 'answer-counter',
        durableState: ['tally'],
        processOutputStream: async ({ part, state }) => {
          if (part.type === 'text-delta') {
            const tally = (state.tally ??= { answers: 0 }) as { answers: number };
            tally.answers += 1;
            log.push(`step:${tally.answers}`);
          }
          if (part.type === 'tool-result') log.push(`chunk:${(state.tally as { answers: number }).answers}`);
          return part;
        },
        processToolResult: async ({ state }) => {
          const tally = state.tally as { answers: number } | undefined;
          log.push(`tool:${tally?.answers}`);
          if (tally) tally.answers = 99;
        },
      });

      const result = await run({ hosts, outputProcessors: () => [counter()] });

      expect(result.modelCalls).toBe(hosts.length);
      expect(log).toEqual(expected);
    },
  );

  it("gives each of the tool calls that run side by side the last model step's values", async () => {
    const log: string[] = [];
    // The tool-result hook reads the count, then edits it in place.
    const counter = (): OutputProcessor => ({
      id: 'answer-counter',
      durableState: ['tally'],
      processOutputStream: async ({ part, state }) => {
        if (part.type === 'text-delta') {
          const tally = (state.tally ??= { answers: 0 }) as { answers: number };
          tally.answers += 1;
          log.push(`step:${tally.answers}`);
        }
        return part;
      },
      processToolResult: async ({ state }) => {
        const tally = state.tally as { answers: number };
        log.push(`tool:${tally.answers}`);
        tally.answers = 99;
      },
    });

    // The first model step calls `note` twice, and both calls run before either returns.
    const result = await run({ hosts: ['A', 'A'], notes: 2, outputProcessors: () => [counter()] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['step:1', 'tool:1', 'tool:1', 'step:2']);
  });

  it('keeps what tool calls that run side by side add to state no processor carries', async () => {
    const log: string[] = [];
    const counter: OutputProcessor = {
      id: 'answer-counter',
      durableState: ['tally'],
      processOutputStream: async ({ part }) => part,
    };
    // Only tool-result hooks touch this processor's state, so the first one creates it.
    const results: OutputProcessor = {
      id: 'result-counter',
      processToolResult: async ({ state }) => {
        state.results = ((state.results as number | undefined) ?? 0) + 1;
        log.push(`tool:${state.results}`);
      },
      processOutputResult: async ({ messages, state }) => {
        log.push(`result:${state.results}`);
        return messages;
      },
    };

    // The first model step calls `note` twice, and both calls run before either returns.
    const result = await run({ hosts: ['A', 'A'], notes: 2, outputProcessors: () => [counter, results] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['tool:1', 'tool:2', 'result:2']);
  });

  it.each([
    { where: 'on one process', hosts: ['A', 'A'] as Process[], expected: ['request:1', 'request:2'] },
    {
      // A's frozen state still holds the first step's count when it runs the third step.
      where: 'when another process runs a step in between',
      hosts: ['A', 'B', 'A'] as Process[],
      expected: ['request:1', 'request:2', 'request:3'],
    },
  ])('keeps counting after a processor freezes its state $where', async ({ hosts, expected }) => {
    const log: string[] = [];
    // Freezing the state object leaves the nested tally editable, as it does on a plain Agent.
    const counter = (): InputProcessor => ({
      id: 'request-counter',
      durableState: ['tally'],
      processLLMRequest: async ({ state }) => {
        const tally = (state.tally ??= { requests: 0 }) as { requests: number };
        tally.requests += 1;
        log.push(`request:${tally.requests}`);
        Object.freeze(state);
      },
    });

    const result = await run({ hosts, inputProcessors: () => [counter()] });

    expect(result.chunks.filter(chunk => chunk.type === 'error')).toEqual([]);
    expect(result.modelCalls).toBe(hosts.length);
    expect(log).toEqual(expected);
  });
});
