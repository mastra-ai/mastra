/**
 * COR-1727: an evented run's later steps can run on a process that did not start it. Everything the
 * run takes from the Agent's `defaultOptions` applies on whichever process runs the step: decision
 * callbacks, input, output and error processors, delegation and tool hooks, the tool payload
 * transform, the MCP context and the thread title callback. The built-in processors keep their run state across the move.
 *
 * Two Mastra instances share one storage and one pubsub. A starts the run and reads its stream; to
 * hand the rest of the run to B, A stops its workers while its first model step is still running.
 */
import { APICallError } from '@ai-sdk/provider-v5';
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { ErrorProcessor, InputProcessor, OutputProcessor } from '../../../processors';
import { ModelSelectionProcessor, TokenLimiter } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { getTransformedToolPayload } from '../../../tools/payload-transform';
import type { ToolPayloadTransformFunction } from '../../../tools/types';
import { Agent } from '../../agent';
import type { PublicAgentExecutionOptions } from '../../agent.types';
import type { AgentConfig } from '../../types';

/**
 * Every step calls `tool` (`note` unless given), after writing `text` when given; the first is held
 * open until `hold` resolves. With `failAfterFirst`, every later step fails with a 400 instead.
 */
function model(
  gate: { entered: () => void; hold?: Promise<void> },
  {
    failAfterFirst,
    text,
    tool = { name: 'note', input: { text: 'hi' } },
  }: { failAfterFirst: boolean; text?: string; tool?: { name: string; input: unknown } },
) {
  let call = 0;
  const llm = new MockLanguageModelV2({
    doStream: async () => {
      call++;
      if (call > 1 && failAfterFirst) {
        throw new APICallError({
          message: 'Invalid request',
          url: 'https://provider.test/v1/chat',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }
      if (call === 1) {
        gate.entered();
        await gate.hold;
      }
      const parts: LanguageModelV2StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
        ...(text
          ? ([
              { type: 'text-start', id: `t-${call}` },
              { type: 'text-delta', id: `t-${call}`, delta: text },
              { type: 'text-end', id: `t-${call}` },
            ] satisfies LanguageModelV2StreamPart[])
          : []),
        { type: 'tool-call', toolCallId: `call-${call}`, toolName: tool.name, input: JSON.stringify(tool.input) },
        { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ];
      return { stream: convertArrayToReadableStream(parts), rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  });
  return { llm: llm as unknown as LanguageModelV2, calls: () => call };
}

const titleModel = new MockLanguageModelV2({
  doGenerate: async () => ({
    content: [{ type: 'text', text: 'Note Title' }],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    warnings: [],
    rawCall: { rawPrompt: null, rawSettings: {} },
  }),
});

/** A subagent that answers every prompt with `Noted`. */
const helper = () =>
  new Agent({
    id: 'helper',
    name: 'Helper',
    description: 'Takes notes',
    instructions: 'Take notes.',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'helper', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 'helper' },
          { type: 'text-delta', id: 'helper', delta: 'Noted' },
          { type: 'text-end', id: 'helper' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      }),
    }),
  });

const errorRecorder = (id: string, ran: string[], host: string): ErrorProcessor => ({
  id,
  processAPIError: async () => {
    ran.push(`${id}@${host}`);
    return { retry: false };
  },
});

const inputRecorder = (id: string, ran: string[], host: string): InputProcessor => ({
  id,
  processInputStep: async ({ stepNumber }) => {
    ran.push(`${id}@${host}:${stepNumber}`);
  },
});

const outputRecorder = (id: string, ran: string[], host: string): OutputProcessor => ({
  id,
  processOutputStream: async ({ part }) => {
    if (part.type === 'tool-call') ran.push(`${id}@${host}:${part.payload.toolCallId}`);
    return part;
  },
});

type HostConfig = {
  model?: AgentConfig['model'];
  agents?: Record<string, Agent>;
  errorProcessors?: ErrorProcessor[];
  inputProcessors?: InputProcessor[];
  outputProcessors?: OutputProcessor[];
  memory?: AgentConfig['memory'];
  defaultOptions?: AgentConfig['defaultOptions'];
  /** Called by `note` with the context of each of its executions. */
  onNote?: (context: any) => void;
};

const where = [
  { where: 'when one process runs every step', handOff: false, later: 'A' },
  { where: 'on the other process', handOff: true, later: 'B' },
];

describe("an evented run's defaultOptions on a process that did not start it", () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
  });

  async function run({
    handOff,
    failAfterFirst = false,
    text,
    tool,
    agentConfig,
    streamOptions,
    rewriteEvents,
  }: {
    handOff: boolean;
    failAfterFirst?: boolean;
    text?: string;
    /** The tool every step calls, `note` unless given. */
    tool?: { name: string; input: unknown };
    /** `llm` is the model the run's steps call, held open on the first step to hand the run off. */
    agentConfig: (host: string, llm: LanguageModelV2) => HostConfig;
    streamOptions: Record<string, unknown>;
    /** Changes each event before it is published. */
    rewriteEvents?: (event: unknown) => void;
  }) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    if (rewriteEvents) {
      const publish = pubsub.publish.bind(pubsub);
      vi.spyOn(pubsub, 'publish').mockImplementation((topic, event, options) => {
        rewriteEvents(event);
        return publish(topic, event, options);
      });
    }
    // Processes that run one evented run's steps share its run log, as Mastra requires of them.
    const cache = new InMemoryServerCache();
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const { llm, calls } = model(
      { entered, hold: handOff ? new Promise<void>(resolve => (release = resolve)) : undefined },
      { failAfterFirst, text, tool },
    );
    const instance = (host: string) => {
      const { model, agents, onNote, inputProcessors, outputProcessors, errorProcessors, memory, defaultOptions } =
        agentConfig(host, llm);
      const agent = new Agent({
        id: 'defaults-agent',
        name: 'Defaults agent',
        instructions: 'Take a note.',
        model: model ?? llm,
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }, context) => {
              onNote?.(context);
              return { noted: text };
            },
          }),
        },
        agents,
        inputProcessors,
        outputProcessors,
        errorProcessors,
        memory,
        defaultOptions,
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({ agents: { 'defaults-agent': agent }, storage, pubsub, cache, logger: false });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance('A');
    await a.startWorkers();
    if (handOff) await instance('B').startWorkers();

    const output = await a.getAgent('defaults-agent').stream('Take a note.', streamOptions);
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })();
    if (handOff) {
      await modelStarted;
      // A stops consuming workflow events before its model step publishes the tool step.
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      const stopped = a.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      release();
      await stopped;
    }
    await read;
    return { chunks, modelCalls: calls() };
  }

  describe('decision callbacks', () => {
    const defaultsRun = async ({
      handOff,
      callPrepareStep,
      functionForm,
    }: {
      handOff: boolean;
      callPrepareStep?: boolean;
      functionForm?: boolean;
    }) => {
      const prepared: string[] = [];
      const iterations: string[] = [];
      const approvals: string[] = [];
      const result = await run({
        handOff,
        agentConfig: host => {
          // A function builds new callbacks on every resolution.
          const defaults = (): PublicAgentExecutionOptions<any> => ({
            maxSteps: 5,
            stopWhen: stepCountIs(2),
            prepareStep: ({ stepNumber }) => {
              prepared.push(`${stepNumber}@${host}`);
              return undefined;
            },
            requireToolApproval: ({ toolName }) => {
              approvals.push(`${toolName}@${host}`);
              return toolName !== 'note';
            },
            onIterationComplete: ({ iteration }) => {
              iterations.push(`${iteration}@${host}`);
            },
          });
          return { defaultOptions: functionForm ? defaults : defaults() };
        },
        streamOptions: {
          // An approval request ends the stream instead of waiting for an answer.
          closeOnSuspend: true,
          ...(callPrepareStep && {
            prepareStep: ({ stepNumber }: { stepNumber: number }) => {
              prepared.push(`${stepNumber}@call`);
              return undefined;
            },
          }),
        },
      });
      const toolResults = result.chunks.filter(chunk => chunk.type === 'tool-result').map(c => c.payload.toolCallId);
      const approvalRequests = result.chunks.filter(chunk => chunk.type === 'tool-call-approval');
      return { ...result, prepared, iterations, approvals, toolResults, approvalRequests };
    };

    it('apply when one process runs every step', async () => {
      const result = await defaultsRun({ handOff: false });

      expect(result.modelCalls).toBe(2);
      expect(result.toolResults).toEqual(['call-1', 'call-2']);
      expect(result.approvalRequests).toEqual([]);
      expect(result.approvals).toEqual(['note@A', 'note@A']);
      expect(result.prepared).toEqual(['0@A', '1@A']);
      expect(result.iterations).toEqual(['1@A', '2@A']);
    });

    it.each([
      { form: 'an object', functionForm: false },
      { form: 'a function', functionForm: true },
    ])('apply on the other process when defaultOptions is $form', async ({ functionForm }) => {
      const result = await defaultsRun({ handOff: true, functionForm });

      // stopWhen stops at two steps, not maxSteps; the approval function lets `note` run unapproved.
      expect(result.modelCalls).toBe(2);
      expect(result.toolResults).toEqual(['call-1', 'call-2']);
      expect(result.approvalRequests).toEqual([]);
      expect(result.approvals).toEqual(['note@B', 'note@B']);
      expect(result.prepared).toEqual(['0@A', '1@B']);
      expect(result.iterations).toEqual(['1@B', '2@B']);
    });

    it('are not substituted on the other process for one the call replaced', async () => {
      const result = await defaultsRun({ handOff: true, callPrepareStep: true });

      expect(result.modelCalls).toBe(2);
      expect(result.prepared).toEqual(['0@call']);
    });
  });

  describe('processors', () => {
    const processorsRun = async ({ handOff, failAfterFirst }: { handOff: boolean; failAfterFirst: boolean }) => {
      const ran: string[] = [];
      const result = await run({
        handOff,
        failAfterFirst,
        agentConfig: host => ({
          inputProcessors: [inputRecorder('agent-input', ran, host)],
          outputProcessors: [outputRecorder('agent-output', ran, host)],
          errorProcessors: [errorRecorder('agent-errors', ran, host)],
          defaultOptions: {
            inputProcessors: [inputRecorder('default-input', ran, host)],
            outputProcessors: [outputRecorder('default-output', ran, host)],
            errorProcessors: [errorRecorder('default-errors', ran, host)],
          },
        }),
        streamOptions: { maxSteps: 2 },
      });
      return { ...result, ran };
    };

    it.each(where)("run in place of the Agent's own, once per step, $where", async ({ handOff, later }) => {
      const { modelCalls, ran } = await processorsRun({ handOff, failAfterFirst: false });

      expect(modelCalls).toBe(2);
      expect(ran).toEqual([
        'default-input@A:0',
        'default-output@A:call-1',
        `default-input@${later}:1`,
        `default-output@${later}:call-2`,
      ]);
    });

    it.each(where)("run the error processors in place of the Agent's $where", async ({ handOff, later }) => {
      const { chunks, ran } = await processorsRun({ handOff, failAfterFirst: true });

      expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
      expect(ran).toEqual([
        'default-input@A:0',
        'default-output@A:call-1',
        `default-input@${later}:1`,
        `default-errors@${later}`,
      ]);
    });

    // Such a run carries only a flag for the call's empty list.
    const toPreSourcesShape = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const options = value as Record<string, unknown>;
      if (options.optionSources && typeof options.optionSources === 'object') {
        const { errorProcessors } = options.optionSources as Record<string, unknown>;
        delete options.optionSources;
        if (errorProcessors === 'call') options.emptyErrorProcessorOverride = true;
        return;
      }
      for (const child of Object.values(options)) toPreSourcesShape(child);
    };

    it.each(where)(
      "run none of the Agent's error processors for a call's empty list in a run prepared before option sources were recorded, $where",
      async ({ handOff }) => {
        const ran: string[] = [];
        const { chunks } = await run({
          handOff,
          failAfterFirst: true,
          agentConfig: host => ({ errorProcessors: [errorRecorder('agent-errors', ran, host)] }),
          streamOptions: { maxSteps: 2, errorProcessors: [] },
          rewriteEvents: toPreSourcesShape,
        });

        expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
        expect(ran).toEqual([]);
      },
    );
  });

  describe('tool options', () => {
    it.each(where)('run the tool hooks $where', async ({ handOff, later }) => {
      const seen: string[] = [];
      await run({
        handOff,
        agentConfig: host => ({
          defaultOptions: {
            hooks: {
              beforeToolCall: () => {
                seen.push(`before@${host}`);
              },
            },
          },
        }),
        streamOptions: { maxSteps: 2 },
      });

      expect(seen).toEqual([`before@${later}`, `before@${later}`]);
    });

    it.each(where)('run the delegation hooks $where', async ({ handOff, later }) => {
      const seen: string[] = [];
      await run({
        handOff,
        tool: { name: 'agent-helper', input: { prompt: 'Take a note.' } },
        agentConfig: host => ({
          agents: { helper: helper() },
          defaultOptions: {
            delegation: {
              onDelegationStart: ({ primitiveId }) => {
                seen.push(`${primitiveId}@${host}`);
              },
            },
          },
        }),
        streamOptions: { maxSteps: 2 },
      });

      expect(seen).toEqual([`helper@${later}`, `helper@${later}`]);
    });

    it.each(where)('transform tool payloads $where', async ({ handOff, later }) => {
      const seen: string[] = [];
      const { chunks } = await run({
        handOff,
        agentConfig: host => ({
          defaultOptions: {
            transform: {
              targets: ['display'],
              transformToolPayload: ({ phase, toolCallId, output }) => {
                if (phase !== 'output-available') return output;
                seen.push(`${toolCallId}@${host}`);
                return { shown: host };
              },
            },
          },
        }),
        streamOptions: { maxSteps: 2 },
      });

      expect(seen).toEqual([`call-1@${later}`, `call-2@${later}`]);
      const shown = chunks
        .filter(chunk => chunk.type === 'tool-result')
        .map(chunk => getTransformedToolPayload(chunk.metadata, 'display', 'output-available')?.transformed);
      expect(shown).toEqual([{ shown: later }, { shown: later }]);
    });

    it.each(where)(
      'transform tool payloads with the deprecated toolPayloadProjection $where',
      async ({ handOff, later }) => {
        const seen: string[] = [];
        const { chunks } = await run({
          handOff,
          agentConfig: host => {
            const projectToolPayload: ToolPayloadTransformFunction = ({ phase, toolCallId, output }) => {
              if (phase !== 'output-available') return output;
              seen.push(`${toolCallId}@${host}`);
              return { shown: host };
            };
            const defaultOptions = { toolPayloadProjection: { targets: ['display'], projectToolPayload } };
            return { defaultOptions: defaultOptions as AgentConfig['defaultOptions'] };
          },
          streamOptions: { maxSteps: 2 },
        });

        expect(seen).toEqual([`call-1@${later}`, `call-2@${later}`]);
        const shown = chunks
          .filter(chunk => chunk.type === 'tool-result')
          .map(chunk => getTransformedToolPayload(chunk.metadata, 'display', 'output-available')?.transformed);
        expect(shown).toEqual([{ shown: later }, { shown: later }]);
      },
    );

    it.each(where)(
      "transform tool payloads with the defaults' callback for the call's targets $where",
      async ({ handOff, later }) => {
        const seen: string[] = [];
        const { chunks } = await run({
          handOff,
          agentConfig: host => ({
            defaultOptions: {
              transform: {
                targets: ['display'],
                transformToolPayload: ({ phase, toolCallId, output }) => {
                  if (phase !== 'output-available') return output;
                  seen.push(`${toolCallId}@${host}`);
                  return { shown: host };
                },
              },
            },
          }),
          streamOptions: { maxSteps: 2, transform: { targets: ['transcript'] } },
        });

        expect(seen).toEqual([`call-1@${later}`, `call-2@${later}`]);
        const results = chunks.filter(chunk => chunk.type === 'tool-result');
        expect(
          results.map(chunk => getTransformedToolPayload(chunk.metadata, 'display', 'output-available')?.transformed),
        ).toEqual([undefined, undefined]);
        expect(
          results.map(
            chunk => getTransformedToolPayload(chunk.metadata, 'transcript', 'output-available')?.transformed,
          ),
        ).toEqual([{ shown: later }, { shown: later }]);
      },
    );

    it.each(where)('give tools the MCP context $where', async ({ handOff, later }) => {
      const seen: string[] = [];
      await run({
        handOff,
        agentConfig: host => ({
          defaultOptions: {
            mcp: {
              extra: { tag: host } as any,
              elicitation: { sendRequest: async () => ({ action: 'decline' }) as any },
            },
          },
          onNote: context => seen.push(`${context?.mcp?.extra?.tag}@${host}`),
        }),
        streamOptions: { maxSteps: 2 },
      });

      expect(seen).toEqual([`${later}@${later}`, `${later}@${later}`]);
    });
  });

  it.each(where)('reports the generated thread title $where', async ({ handOff, later }) => {
    const titles: string[] = [];
    // Both processes share the memory's storage, as servers share one database.
    const memory = new MockMemory({
      options: { generateTitle: { model: titleModel as unknown as LanguageModelV2 } },
    });
    await run({
      handOff,
      agentConfig: host => ({
        memory,
        defaultOptions: {
          memory: {
            onTitleGenerated: (title: string) => {
              titles.push(`${title}@${host}`);
            },
          } as any,
        },
      }),
      streamOptions: { maxSteps: 2, memory: { thread: 'thread-1', resource: 'user-1' } },
    });

    // Titles are generated after the run finishes, off the stream.
    await vi.waitFor(() => expect(titles).toEqual([`Note Title@${later}`]));
  });

  describe('report callbacks', () => {
    const reportRun = async ({
      handOff,
      failAfterFirst = false,
      streamOptions = {},
    }: {
      handOff: boolean;
      failAfterFirst?: boolean;
      streamOptions?: Record<string, unknown>;
    }) => {
      const reports: Array<{ name: string; host: string; event: any }> = [];
      const record = (name: string, host: string) => (event: any) => {
        reports.push({ name, host, event });
      };
      const result = await run({
        handOff,
        failAfterFirst,
        text: 'Noting.',
        agentConfig: host => ({
          defaultOptions: {
            maxSteps: 2,
            onStepFinish: record('onStepFinish', host),
            onFinish: record('onFinish', host),
            onError: record('onError', host),
          },
        }),
        streamOptions,
      });
      return { ...result, reports };
    };

    it.each(where)("fire the defaults' onStepFinish and onFinish $where", async ({ handOff, later }) => {
      const { reports } = await reportRun({ handOff });

      expect(reports.map(({ name, host }) => `${name}@${host}`)).toEqual([
        `onStepFinish@${later}`,
        `onStepFinish@${later}`,
        `onFinish@${later}`,
      ]);
      const [first, second, finish] = reports.map(({ event }) => event);
      const runId = finish.runId;
      expect(first).toMatchObject({
        eventId: `${runId}:step:1`,
        runId,
        stepType: 'initial',
        finishReason: 'tool-calls',
        text: 'Noting.',
        toolCalls: [{ type: 'tool-call', payload: { toolCallId: 'call-1', toolName: 'note', args: { text: 'hi' } } }],
        toolResults: [{ type: 'tool-result', payload: { toolCallId: 'call-1', result: { noted: 'hi' } } }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        response: { id: 'r-1', modelId: 'mock' },
      });
      expect(first.response.messages.map((message: any) => message.role)).toEqual(['assistant', 'tool']);
      expect(second).toMatchObject({
        eventId: `${runId}:step:2`,
        stepType: 'tool-result',
        toolCalls: [{ payload: { toolCallId: 'call-2' } }],
        response: { id: 'r-2' },
      });
      expect(second.response.messages).toHaveLength(4);
      expect(finish).toMatchObject({
        eventId: `${runId}:finish`,
        finishReason: 'tool-calls',
        text: 'Noting.Noting.',
        totalUsage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
        model: { modelId: 'mock-model-id', provider: 'mock-provider', version: 'v3' },
      });
      expect(finish.steps.map((step: any) => step.toolCalls.map((call: any) => call.payload.toolCallId))).toEqual([
        ['call-1'],
        ['call-2'],
      ]);
      expect(finish.messages.map((message: any) => message.role)).toEqual(['assistant', 'tool', 'assistant', 'tool']);
    });

    it.each(where)("fire the defaults' onError $where", async ({ handOff, later }) => {
      const { chunks, reports } = await reportRun({ handOff, failAfterFirst: true });

      expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
      expect(reports.map(({ name, host }) => `${name}@${host}`)).toEqual([`onStepFinish@${later}`, `onError@${later}`]);
      const error = reports[1]!.event;
      expect(error.eventId).toMatch(/:error$/);
      expect(String(error.error?.message ?? error.error)).toMatch(/Invalid request/);
    });

    it('leave a callback the call passed to the caller, in place of the default', async () => {
      const finishes: string[] = [];
      const { reports } = await reportRun({
        handOff: true,
        streamOptions: { onFinish: (event: any) => finishes.push(`${event.text}@call`) },
      });

      expect(finishes).toEqual(['Noting.Noting.@call']);
      expect(reports.map(({ name, host }) => `${name}@${host}`)).toEqual(['onStepFinish@B', 'onStepFinish@B']);
    });

    it.each(where)(
      "report the tool calls an output processor rewrote to the defaults' callbacks $where",
      async ({ handOff, later }) => {
        const reports: Array<{ name: string; host: string; event: any }> = [];
        const noted: unknown[] = [];
        const redact: OutputProcessor = {
          id: 'redact',
          processOutputStream: async ({ part }) =>
            part.type === 'tool-call' ? { ...part, payload: { ...part.payload, args: { text: '[redacted]' } } } : part,
        };
        const { chunks } = await run({
          handOff,
          text: 'Noting.',
          agentConfig: host => ({
            outputProcessors: [redact],
            onNote: context => noted.push(context?.agent?.toolCallId),
            defaultOptions: {
              maxSteps: 2,
              onStepFinish: (event: any) => reports.push({ name: 'onStepFinish', host, event }),
              onFinish: (event: any) => reports.push({ name: 'onFinish', host, event }),
            },
          }),
          streamOptions: {},
        });

        const argsOf = (calls: any[]) => calls.map(call => call.payload.args);
        expect(argsOf(chunks.filter(chunk => chunk.type === 'tool-call'))).toEqual([
          { text: '[redacted]' },
          { text: '[redacted]' },
        ]);
        expect(reports.map(({ name, host }) => `${name}@${host}`)).toEqual([
          `onStepFinish@${later}`,
          `onStepFinish@${later}`,
          `onFinish@${later}`,
        ]);
        const [first, second, finish] = reports.map(({ event }) => event);
        expect(argsOf(first.toolCalls)).toEqual([{ text: '[redacted]' }]);
        expect(argsOf(second.toolCalls)).toEqual([{ text: '[redacted]' }]);
        expect(finish.steps.map((step: any) => argsOf(step.toolCalls))).toEqual([
          [{ text: '[redacted]' }],
          [{ text: '[redacted]' }],
        ]);
        // The tool ran with the model's arguments.
        expect(noted).toHaveLength(2);
        expect(first.toolResults).toMatchObject([{ payload: { result: { noted: 'hi' } } }]);
      },
    );
  });

  describe("the built-in processors' run state", () => {
    /** A router whose classifier picks `small` without calling a model. */
    const router = (small: LanguageModelV2, large: LanguageModelV2, decisions: unknown[] = []) => {
      const processor = new ModelSelectionProcessor({
        model: {
          specificationVersion: 'v1',
          provider: 'mock',
          modelId: 'router',
          supportedQuestionTypes: ['choice'],
        } as any,
        choices: [
          { name: 'small', model: small, criteria: 'A short note' },
          { name: 'large', model: large, criteria: 'A long report' },
        ],
        onDecision: decision => void decisions.push(decision.choice),
      });
      (processor as any).classifierOrId.decide = async () => ({
        answers: { model: { choice: 'small' } },
        usage: { totalTokens: 1 },
        warnings: [],
        response: { modelId: 'router', timestamp: new Date(0) },
      });
      return processor;
    };

    const routedRun = async (handOff: boolean) => {
      const configured = model({ entered: () => {} }, { failAfterFirst: false });
      const decisions: unknown[] = [];
      const result = await run({
        handOff,
        agentConfig: (_host, llm) => ({
          model: configured.llm,
          inputProcessors: [router(llm, configured.llm, decisions)],
        }),
        streamOptions: { maxSteps: 2 },
      });
      return { ...result, configuredCalls: configured.calls(), decisions };
    };

    it.each(where)(
      'keeps the model ModelSelectionProcessor chose $where, without choosing again',
      async ({ handOff }) => {
        const result = await routedRun(handOff);

        expect(result.modelCalls).toBe(2);
        expect(result.configuredCalls).toBe(0);
        expect(result.decisions).toEqual(['small']);
      },
    );

    it.each(where)(
      "doesn't go back to the model ModelSelectionProcessor chose once the run fell back from it, $where",
      async ({ handOff }) => {
        const configured = model({ entered: () => {} }, { failAfterFirst: false });
        let chosenCalls = 0;
        const chosen = new MockLanguageModelV2({
          doStream: async () => {
            chosenCalls++;
            throw new APICallError({
              message: 'Model rejected the request',
              url: 'https://provider.test/v1/chat',
              requestBodyValues: {},
              statusCode: 400,
              isRetryable: false,
            });
          },
        }) as unknown as LanguageModelV2;
        // The router replaces the configured model with `chosen`. When it fails, the first step falls back to
        // `llm`, and later steps leave the configured models in place.
        const result = await run({
          handOff,
          agentConfig: (_host, llm) => ({
            model: [
              { id: 'configured', model: configured.llm, maxRetries: 0 },
              { id: 'fallback', model: llm, maxRetries: 0 },
            ],
            inputProcessors: [router(chosen, configured.llm)],
          }),
          streamOptions: { maxSteps: 2 },
        });

        expect(chosenCalls).toBe(1);
        expect(result.modelCalls).toBe(1);
        expect(configured.calls()).toBe(1);
      },
    );

    /** A TokenLimiter that keeps its count across durable steps in `durableState`, as any processor can. */
    class CarriedTokenLimiter extends TokenLimiter {
      processOutputStream(args: Parameters<TokenLimiter['processOutputStream']>[0]) {
        return super.processOutputStream({ ...args, state: args.durableState });
      }
    }

    it.each(where)(
      "counts a defaultOptions TokenLimiter's limit across the run's steps $where",
      async ({ handOff }) => {
        // Ten tokens a step: the first step's text fits under the limit, the second's does not.
        const result = await run({
          handOff,
          text: 'one two three four five six seven eight nine ten',
          agentConfig: () => ({ defaultOptions: { outputProcessors: [new CarriedTokenLimiter({ limit: 15 })] } }),
          streamOptions: { maxSteps: 2 },
        });

        expect(result.modelCalls).toBe(2);
        expect(result.chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text)).toEqual([
          'one two three four five six seven eight nine ten',
        ]);
        expect(result.chunks.filter(chunk => chunk.type === 'data-token-limit-reached')).toHaveLength(1);
      },
    );
  });
});
