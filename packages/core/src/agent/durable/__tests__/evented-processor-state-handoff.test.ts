/**
 * COR-1727: an evented run's later steps can run on a process that did not start it. A processor's
 * `durableState` travels with the run, so the processor continues where the last step left it.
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
import { TokenLimiter } from '../../../processors';
import type { InputProcessor, OutputProcessor } from '../../../processors';
import { ProcessorStepSchema } from '../../../processors/step-schema';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { createStep, createWorkflow } from '../../../workflows';
import { Agent } from '../../agent';

type Process = 'A' | 'B';

const TEXT = 'one two three four five six seven eight nine ten';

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
    starterRunsSteps = true,
  }: {
    hosts: Process[];
    finishOn?: Process;
    notes?: number;
    inputProcessors?: (process: Process) => InputProcessor[];
    outputProcessors?: (process: Process) => OutputProcessor[];
    /** Whether process A, which starts the run, runs workers. Without them, every step runs on B. */
    starterRunsSteps?: boolean;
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
      const mastra = new Mastra({
        agents: { 'limited-agent': agent },
        storage,
        pubsub,
        cache,
        logger: false,
        ...(process === 'A' && !starterRunsSteps ? { workers: false as const } : {}),
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const processes = { A: instance('A'), B: instance('B') };
    // Process A always starts the run; the first model step runs on hosts[0].
    await processes[hosts[0]!].startWorkers();

    const output = await processes.A.getAgent('limited-agent').stream('Take a note.', { maxSteps: hosts.length });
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

  const next = (value: unknown) => ((value as number | undefined) ?? 0) + 1;

  /** Counts the answers it sees in `durableState`, logging each count and where it ran. */
  const answerCounter = (process: Process, log: string[]): OutputProcessor => ({
    id: 'answer-counter',
    processOutputStream: async ({ part, durableState }) => {
      if (part.type === 'text-delta') {
        durableState.answers = next(durableState.answers);
        log.push(`step:${durableState.answers}@${process}`);
      }
      return part;
    },
  });

  it.each([
    { where: 'on one process', hosts: ['A', 'A'] as Process[] },
    { where: 'on another process', hosts: ['A', 'B'] as Process[] },
  ])("continues a processor's durableState across the run's steps $where", async ({ hosts }) => {
    const log: string[] = [];

    const result = await run({ hosts, outputProcessors: process => [answerCounter(process, log)] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual([`step:1@${hosts[0]}`, `step:2@${hosts[1]}`]);
  });

  it.each([
    { where: 'on one process', hosts: ['A', 'A'] as Process[], inWorkflow: false },
    { where: 'on another process', hosts: ['A', 'B'] as Process[], inWorkflow: false },
    {
      where: 'on another process inside a workflow used as a processor',
      hosts: ['A', 'B'] as Process[],
      inWorkflow: true,
    },
  ])("counts TokenLimiter's limit across the run's steps $where", async ({ hosts, inWorkflow }) => {
    const limiter = () => {
      const processor = new TokenLimiter({ limit: 15 });
      if (!inWorkflow) return processor;
      return createWorkflow({
        id: 'limiting',
        options: { validateInputs: false },
        inputSchema: ProcessorStepSchema,
        outputSchema: ProcessorStepSchema,
      })
        .then(createStep(processor))
        .commit();
    };

    // Ten tokens a step: the first step's text fits under the limit, the second's does not.
    const result = await run({ hosts, outputProcessors: () => [limiter()] });

    expect(result.modelCalls).toBe(2);
    expect(result.chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([TEXT]);
    expect(result.chunks.filter(chunk => chunk.type === 'data-token-limit-reached')).toHaveLength(1);
  });

  it("keeps a processor's state to the process it ran in", async () => {
    const log: string[] = [];
    const counter = (process: Process): OutputProcessor => ({
      id: 'answer-counter',
      processOutputStream: async ({ part, state }) => {
        if (part.type === 'text-delta') {
          state.answers = next(state.answers);
          log.push(`step:${state.answers}@${process}`);
        }
        return part;
      },
    });

    await run({ hosts: ['A', 'B'], outputProcessors: process => [counter(process)] });

    expect(log).toEqual(['step:1@A', 'step:1@B']);
  });

  it('continues the durableState of an input processor that only takes part in the model request', async () => {
    const log: string[] = [];
    const requests = (process: Process): InputProcessor => ({
      id: 'request-counter',
      processLLMRequest: async ({ durableState }) => {
        durableState.requests = next(durableState.requests);
        log.push(`request:${durableState.requests}@${process}`);
      },
    });

    const result = await run({ hosts: ['A', 'B'], inputProcessors: process => [requests(process)] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['request:1@A', 'request:2@B']);
  });

  it('gives processors that share an id one durableState', async () => {
    const log: string[] = [];
    const requests = (process: Process): InputProcessor => ({
      id: 'counter',
      processLLMRequest: async ({ durableState }) => {
        durableState.requests = next(durableState.requests);
        log.push(`request:${durableState.requests}@${process}`);
      },
    });
    const answers = (process: Process): OutputProcessor => ({
      id: 'counter',
      processOutputStream: async ({ part, durableState }) => {
        if (part.type === 'text-delta') {
          durableState.answers = next(durableState.answers);
          log.push(`answer:${durableState.answers}/${durableState.requests}@${process}`);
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
    expect(log).toEqual(['request:1@A', 'answer:1/1@A', 'request:2@B', 'answer:2/2@B']);
  });

  it('gives a process that ran an earlier step the saved values, not its own copy', async () => {
    const log: string[] = [];
    const counter = (process: Process): OutputProcessor => ({
      ...answerCounter(process, log),
      processOutputResult: async ({ messages, durableState }) => {
        log.push(`result:${durableState.answers}@${process}`);
        return messages;
      },
    });

    // A runs the first step, B the second; A runs what follows, with step 1's count still in memory.
    const result = await run({ hosts: ['A', 'B'], finishOn: 'A', outputProcessors: process => [counter(process)] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['step:1@A', 'step:2@B', 'result:2@A']);
  });

  it('gives the first model step what processInput put in durableState when another process runs it', async () => {
    const log: string[] = [];
    const tagger = (process: Process): InputProcessor => ({
      id: 'tagger',
      processInput: async ({ messages, durableState }) => {
        durableState.tag = `from-${process}`;
        return messages;
      },
      processInputStep: async ({ durableState }) => {
        log.push(`step:${durableState.tag}@${process}`);
      },
    });

    // A starts the run and runs processInput; B runs both model steps.
    const result = await run({
      hosts: ['B', 'B'],
      starterRunsSteps: false,
      inputProcessors: process => [tagger(process)],
    });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['step:from-A@B', 'step:from-A@B']);
  });

  it.each([
    {
      where: 'on one process',
      hosts: ['A', 'A'] as Process[],
      expected: ['step:1', 'tool:1', 'refused', 'chunk:1', 'refused', 'step:2'],
    },
    {
      where: 'when another process ran the last model step',
      hosts: ['A', 'B', 'A'] as Process[],
      // B didn't run the first model step, so the first call's tool-result hook doesn't run there.
      expected: ['step:1', 'chunk:1', 'refused', 'step:2', 'tool:2', 'refused', 'chunk:2', 'refused', 'step:3'],
    },
  ])(
    "gives a tool call's processors the last model step's values and refuses their writes $where",
    async ({ hosts, expected }) => {
      const log: string[] = [];
      const write = (durableState: Record<string, unknown>) => {
        try {
          (durableState.tally as { answers: number }).answers = 99;
        } catch (error) {
          if (error instanceof TypeError) log.push('refused');
          else throw error;
        }
      };
      const counter = (): OutputProcessor => ({
        id: 'answer-counter',
        processOutputStream: async ({ part, durableState }) => {
          if (part.type === 'text-delta') {
            const tally = (durableState.tally ??= { answers: 0 }) as { answers: number };
            tally.answers += 1;
            log.push(`step:${tally.answers}`);
          }
          if (part.type === 'tool-result') {
            log.push(`chunk:${(durableState.tally as { answers: number }).answers}`);
            write(durableState);
          }
          return part;
        },
        processToolResult: async ({ durableState }) => {
          log.push(`tool:${(durableState.tally as { answers: number }).answers}`);
          write(durableState as Record<string, unknown>);
        },
      });

      const result = await run({ hosts, outputProcessors: () => [counter()] });

      expect(result.modelCalls).toBe(hosts.length);
      expect(log).toEqual(expected);
    },
  );

  it("gives each of the tool calls that run side by side the last model step's values", async () => {
    const log: string[] = [];
    const counter = (): OutputProcessor => ({
      ...answerCounter('A', []),
      processToolResult: async ({ durableState }) => {
        log.push(`tool:${durableState.answers}`);
      },
    });

    // The first model step calls `note` twice, and both calls run before either returns.
    const result = await run({ hosts: ['A', 'A'], notes: 2, outputProcessors: () => [counter()] });

    expect(result.modelCalls).toBe(2);
    expect(log).toEqual(['tool:1', 'tool:1']);
  });

  it('fails the run when a processor puts a value storage cannot keep in durableState', async () => {
    const dated: OutputProcessor = {
      id: 'dated',
      processOutputStream: async ({ part, durableState }) => {
        durableState.at = new Date(0);
        return part;
      },
    };

    const result = await run({ hosts: ['A'], outputProcessors: () => [dated] });

    expect(result.modelCalls).toBe(1);
    const error = result.chunks.find(chunk => chunk.type === 'error');
    expect(JSON.stringify(error?.payload)).toContain('PROCESSOR_DURABLE_STATE_NOT_JSON');
  });
});
