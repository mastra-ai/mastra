/**
 * COR-1727: an evented run's later steps can run on a process that did not start it.
 *
 * - Functions passed to `stream()` exist only in the process that started the run. The other process
 *   says which of the call's options do not apply there, and never substitutes the Agent's own value
 *   for one the call replaced: a call that passed its own error processors gets none of the Agent's.
 * - Decision callbacks the run took from the Agent's `defaultOptions` (`stopWhen`, `prepareStep`,
 *   `requireToolApproval`, `onIterationComplete`) apply on every process.
 * - Run hooks on the Agent and on Mastra report each step from the process that ran it, once.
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
import { noopLogger } from '../../../logger/noop-logger';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { ErrorProcessor, InputProcessor, OutputProcessor } from '../../../processors';
import { ModelSelectionProcessor, TokenLimiter } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { RunHooks } from '../../run-hooks';
import type { AgentConfig, PublicAgentExecutionOptions } from '../../types';

/**
 * Every step calls `note`, after writing `text` when given; the first is held open until `hold`
 * resolves. With `failAfterFirst`, every later step fails with a 400 instead.
 */
function model(
  gate: { entered: () => void; hold?: Promise<void> },
  { failAfterFirst, text }: { failAfterFirst: boolean; text?: string },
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
        { type: 'tool-call', toolCallId: `call-${call}`, toolName: 'note', input: JSON.stringify({ text: 'hi' }) },
        { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ];
      return { stream: convertArrayToReadableStream(parts), rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  });
  return { llm: llm as unknown as LanguageModelV2, calls: () => call };
}

const recorder = (id: string, ran: string[], host: string): ErrorProcessor => ({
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

describe('evented run whose later steps run on a process that did not start it', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
  });

  async function run({
    handOff,
    failAfterFirst,
    text,
    agentConfig,
    streamOptions,
  }: {
    handOff: boolean;
    failAfterFirst: boolean;
    text?: string;
    /** `llm` is the model the run's steps call, held open on the first step to hand the run off. */
    agentConfig: (
      host: string,
      llm: LanguageModelV2,
    ) => {
      model?: AgentConfig['model'];
      errorProcessors?: ErrorProcessor[];
      inputProcessors?: InputProcessor[];
      outputProcessors?: OutputProcessor[];
      defaultOptions?: AgentConfig['defaultOptions'];
      memory?: AgentConfig['memory'];
      runHooks?: RunHooks;
      mastraRunHooks?: RunHooks;
    };
    streamOptions: Record<string, unknown>;
  }) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    // Processes that run one evented run's steps share its run log, as Mastra requires of them.
    const cache = new InMemoryServerCache();
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const { llm, calls } = model(
      { entered, hold: handOff ? new Promise<void>(resolve => (release = resolve)) : undefined },
      { failAfterFirst, text },
    );
    const instance = (host: string) => {
      const {
        model,
        errorProcessors,
        inputProcessors,
        outputProcessors,
        defaultOptions,
        memory,
        runHooks,
        mastraRunHooks,
      } = agentConfig(host, llm);
      const agent = new Agent({
        id: 'call-options-agent',
        name: 'Call options agent',
        instructions: 'Take a note.',
        model: model ?? llm,
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }) => ({ noted: text }),
          }),
        },
        errorProcessors,
        inputProcessors,
        outputProcessors,
        defaultOptions,
        memory,
        runHooks,
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { 'call-options-agent': agent },
        storage,
        pubsub,
        cache,
        logger: false,
        runHooks: mastraRunHooks,
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const warn = vi.spyOn(noopLogger, 'warn');
    const a = instance('A');
    await a.startWorkers();
    if (handOff) await instance('B').startWorkers();

    const output = await a.getAgent('call-options-agent').stream('Take a note.', streamOptions);
    const chunks: any[] = [];
    let streamError: Error | undefined;
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })().catch(error => {
      streamError = error;
    });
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
    const warnings = warn.mock.calls.map(([message]) => String(message));
    return { chunks, streamError, modelCalls: calls(), warnings, runId: output.runId };
  }

  describe('options passed to the call', () => {
    const errorRun = async (handOff: boolean) => {
      const ran: string[] = [];
      const result = await run({
        handOff,
        failAfterFirst: true,
        agentConfig: host => ({ errorProcessors: [recorder('agent-errors', ran, host)] }),
        streamOptions: { onFinish: vi.fn(), errorProcessors: [recorder('call-errors', ran, 'A')] },
      });
      const handOffWarnings = result.warnings.filter(message =>
        message.includes('continues in a process that did not start it'),
      );
      return { ...result, ran, handOffWarnings };
    };

    it("runs the call's error processors, not the Agent's, when one process runs every step", async () => {
      const { chunks, ran, handOffWarnings } = await errorRun(false);

      expect(chunks.find(chunk => chunk.type === 'tool-result')?.payload.result).toEqual({ noted: 'hi' });
      expect(ran).toEqual(['call-errors@A']);
      expect(handOffWarnings).toEqual([]);
    });

    it("runs neither the call's nor the Agent's error processors on the other process, and says why", async () => {
      const { chunks, ran, handOffWarnings } = await errorRun(true);

      expect(chunks.find(chunk => chunk.type === 'tool-result')?.payload.result).toEqual({ noted: 'hi' });
      expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
      expect(ran).toEqual([]);
      expect(handOffWarnings).toEqual([
        expect.stringMatching(
          /^\[DurableAgent:call-options-agent\] Run \S+ continues in a process that did not start it\. .*: onFinish, errorProcessors\.$/,
        ),
      ]);
    });

    const inputRun = async (handOff: boolean) => {
      const ran: string[] = [];
      const result = await run({
        handOff,
        failAfterFirst: false,
        agentConfig: host => ({ inputProcessors: [inputRecorder('agent-input', ran, host)] }),
        streamOptions: { maxSteps: 2, inputProcessors: [inputRecorder('call-input', ran, 'A')] },
      });
      const handOffWarnings = result.warnings.filter(message =>
        message.includes('continues in a process that did not start it'),
      );
      return { ...result, ran, handOffWarnings };
    };

    it("runs the call's input processors in place of the Agent's on every step", async () => {
      const { modelCalls, ran, handOffWarnings } = await inputRun(false);

      expect(modelCalls).toBe(2);
      expect(ran).toEqual(['call-input@A:0', 'call-input@A:1']);
      expect(handOffWarnings).toEqual([]);
    });

    it("runs neither the call's nor the Agent's input processors on the other process, and says why", async () => {
      const { modelCalls, ran, handOffWarnings } = await inputRun(true);

      expect(modelCalls).toBe(2);
      expect(ran).toEqual(['call-input@A:0']);
      expect(handOffWarnings).toEqual([
        expect.stringMatching(
          /^\[DurableAgent:call-options-agent\] Run \S+ continues in a process that did not start it\. .*: inputProcessors\.$/,
        ),
      ]);
    });
  });

  describe("the built-in processors' run state", () => {
    const routedRun = async (handOff: boolean) => {
      const configured = model({ entered: () => {} }, { failAfterFirst: false });
      const decisions: unknown[] = [];
      const result = await run({
        handOff,
        failAfterFirst: false,
        agentConfig: (_host, llm) => {
          const router = new ModelSelectionProcessor({
            model: {
              specificationVersion: 'v1',
              provider: 'mock',
              modelId: 'router',
              supportedQuestionTypes: ['choice'],
            } as any,
            choices: [
              { name: 'small', model: llm, criteria: 'A short note' },
              { name: 'large', model: configured.llm, criteria: 'A long report' },
            ],
            onDecision: decision => void decisions.push(decision.choice),
          });
          // The classifier answers without calling a model.
          (router as any).classifierOrId.decide = async () => ({
            answers: { model: { choice: 'small' } },
            usage: { totalTokens: 1 },
            warnings: [],
            response: { modelId: 'router', timestamp: new Date(0) },
          });
          return { model: configured.llm, inputProcessors: [router] };
        },
        streamOptions: { maxSteps: 2 },
      });
      return { ...result, configuredCalls: configured.calls(), decisions };
    };

    it.each([
      { where: 'when one process runs every step', handOff: false },
      { where: 'on the other process', handOff: true },
    ])('keeps the model ModelSelectionProcessor chose $where, without choosing again', async ({ handOff }) => {
      const result = await routedRun(handOff);

      expect(result.modelCalls).toBe(2);
      expect(result.configuredCalls).toBe(0);
      expect(result.decisions).toEqual(['small']);
    });

    // Ten tokens a step: the first step's text fits under the limit, the second's does not.
    const limitedRun = async (handOff: boolean) => {
      const result = await run({
        handOff,
        failAfterFirst: false,
        text: 'one two three four five six seven eight nine ten',
        agentConfig: () => ({ outputProcessors: [new TokenLimiter({ limit: 15 })] }),
        streamOptions: { maxSteps: 2 },
      });
      return {
        ...result,
        texts: result.chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload.text),
        limitReached: result.chunks.filter(chunk => chunk.type === 'data-token-limit-reached'),
      };
    };

    it.each([
      { where: 'when one process runs every step', handOff: false },
      { where: 'on the other process', handOff: true },
    ])("counts TokenLimiter's limit across the run's steps $where", async ({ handOff }) => {
      const result = await limitedRun(handOff);

      expect(result.modelCalls).toBe(2);
      expect(result.texts).toEqual(['one two three four five six seven eight nine ten']);
      expect(result.limitReached).toHaveLength(1);
    });
  });

  describe("decision callbacks from the Agent's defaultOptions", () => {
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
        failAfterFirst: false,
        agentConfig: host => {
          // A function builds new callbacks on every resolution.
          const defaults = (): PublicAgentExecutionOptions => ({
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

    it('applies them when one process runs every step', async () => {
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
    ])('applies them on the other process when defaultOptions is $form', async ({ functionForm }) => {
      const result = await defaultsRun({ handOff: true, functionForm });

      // stopWhen stops at two steps, not maxSteps; the approval function lets `note` run unapproved.
      expect(result.modelCalls).toBe(2);
      expect(result.toolResults).toEqual(['call-1', 'call-2']);
      expect(result.approvalRequests).toEqual([]);
      expect(result.approvals).toEqual(['note@B', 'note@B']);
      expect(result.prepared).toEqual(['0@A', '1@B']);
      expect(result.iterations).toEqual(['1@B', '2@B']);
    });

    it("does not substitute the Agent's callback for one the call replaced", async () => {
      const result = await defaultsRun({ handOff: true, callPrepareStep: true });

      expect(result.modelCalls).toBe(2);
      expect(result.prepared).toEqual(['0@call']);
    });
  });

  describe("processors from the Agent's defaultOptions", () => {
    const defaultsRun = async ({ handOff, failAfterFirst }: { handOff: boolean; failAfterFirst: boolean }) => {
      const ran: string[] = [];
      const result = await run({
        handOff,
        failAfterFirst,
        agentConfig: host => ({
          inputProcessors: [inputRecorder('agent-input', ran, host)],
          errorProcessors: [recorder('agent-errors', ran, host)],
          defaultOptions: {
            inputProcessors: [inputRecorder('default-input', ran, host)],
            errorProcessors: [recorder('default-errors', ran, host)],
          },
        }),
        streamOptions: { maxSteps: 2 },
      });
      const handOffWarnings = result.warnings.filter(message =>
        message.includes('continues in a process that did not start it'),
      );
      return { ...result, ran, handOffWarnings };
    };

    const where = [
      { where: 'when one process runs every step', handOff: false, later: 'A' },
      { where: 'on the other process', handOff: true, later: 'B' },
    ];

    it.each(where)("runs the input processors in place of the Agent's $where", async ({ handOff, later }) => {
      const { modelCalls, ran, handOffWarnings } = await defaultsRun({ handOff, failAfterFirst: false });

      expect(modelCalls).toBe(2);
      expect(ran).toEqual(['default-input@A:0', `default-input@${later}:1`]);
      expect(handOffWarnings).toEqual([]);
    });

    it.each(where)("runs the error processors in place of the Agent's $where", async ({ handOff, later }) => {
      const { chunks, ran, handOffWarnings } = await defaultsRun({ handOff, failAfterFirst: true });

      expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
      expect(ran).toEqual(['default-input@A:0', `default-input@${later}:1`, `default-errors@${later}`]);
      expect(handOffWarnings).toEqual([]);
    });
  });

  describe('run hooks on the Agent and on Mastra', () => {
    const titleModel = new MockLanguageModelV2({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'Note Title' }],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
        rawCall: { rawPrompt: null, rawSettings: {} },
      }),
    });

    const recording =
      (log: { entry: string; event: any }[]) =>
      (level: string, process: string): RunHooks => {
        const record = (hook: keyof RunHooks) => (event: any) => {
          log.push({ entry: `${level}:${hook}@${process}`, event });
        };
        return {
          onStepFinish: record('onStepFinish'),
          onFinish: record('onFinish'),
          onError: record('onError'),
          onSuspend: record('onSuspend'),
          onTitleGenerated: record('onTitleGenerated'),
        };
      };

    it.each([
      { handOff: false, host: 'A' },
      { handOff: true, host: 'B' },
    ])('report each step once, from the process that ran it (hand off: $handOff)', async ({ handOff, host }) => {
      const log: { entry: string; event: any }[] = [];
      const hooks = recording(log);
      // Both processes share the memory's storage, as servers share one database.
      const memory = new MockMemory({
        options: { generateTitle: { model: titleModel as unknown as LanguageModelV2, emitEvent: true } },
      });

      const { chunks, runId } = await run({
        handOff,
        failAfterFirst: false,
        agentConfig: process => ({
          defaultOptions: { maxSteps: 5, stopWhen: stepCountIs(2) },
          memory,
          runHooks: hooks('agent', process),
          mastraRunHooks: hooks('mastra', process),
        }),
        streamOptions: {
          memory: { thread: 'thread-hooks', resource: 'user-1' },
          requestContext: new RequestContext([['tenant', 'acme']]),
        },
      });

      // The title is saved alongside the finish, so its hooks may run on either side of onFinish.
      const reports = log.filter(({ entry }) => !entry.includes('onTitleGenerated'));
      expect(reports.map(({ entry }) => entry)).toEqual([
        `mastra:onStepFinish@${host}`,
        `agent:onStepFinish@${host}`,
        `mastra:onStepFinish@${host}`,
        `agent:onStepFinish@${host}`,
        `mastra:onFinish@${host}`,
        `agent:onFinish@${host}`,
      ]);
      expect(reports.map(({ event }) => event.eventId)).toEqual([
        `${runId}:step:1`,
        `${runId}:step:1`,
        `${runId}:step:2`,
        `${runId}:step:2`,
        `${runId}:finish`,
        `${runId}:finish`,
      ]);
      expect(reports.map(({ event }) => event.totalUsage.totalTokens)).toEqual([2, 2, 4, 4, 4, 4]);
      expect(reports[2]!.event).toMatchObject({
        finishReason: 'tool-calls',
        toolCalls: [{ toolCallId: 'call-2', toolName: 'note', args: { text: 'hi' } }],
        toolResults: [{ toolCallId: 'call-2', toolName: 'note', result: { noted: 'hi' } }],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
      for (const { event } of log) {
        expect(event).toMatchObject({
          runId,
          agentId: 'call-options-agent',
          threadId: 'thread-hooks',
          resourceId: 'user-1',
        });
        expect(event.requestContext.get('tenant')).toBe('acme');
      }

      await vi.waitFor(() =>
        expect(log.filter(({ entry }) => entry.includes('onTitleGenerated')).map(({ entry }) => entry)).toEqual([
          `mastra:onTitleGenerated@${host}`,
          `agent:onTitleGenerated@${host}`,
        ]),
      );
      expect(log.find(({ entry }) => entry.includes('onTitleGenerated'))!.event).toMatchObject({
        eventId: `${runId}:title`,
        title: 'Note Title',
      });
      // The stream that started the run still gets the title, whichever process generated it.
      expect(chunks.find(chunk => chunk.type === 'data-thread-title')?.data).toEqual({
        threadId: 'thread-hooks',
        title: 'Note Title',
      });
    });

    it('report a step that fails on the other process once, from that process', async () => {
      const log: { entry: string; event: any }[] = [];
      const hooks = recording(log);

      const { chunks, runId } = await run({
        handOff: true,
        failAfterFirst: true,
        agentConfig: process => ({ runHooks: hooks('agent', process), mastraRunHooks: hooks('mastra', process) }),
        streamOptions: {},
      });

      expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
      expect(log.map(({ entry }) => entry)).toEqual([
        'mastra:onStepFinish@B',
        'agent:onStepFinish@B',
        'mastra:onError@B',
        'agent:onError@B',
      ]);
      expect(log[3]!.event).toMatchObject({
        eventId: `${runId}:error`,
        error: { name: 'AI_APICallError', message: 'Invalid request' },
        totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    });

    it('report a run whose stopWhen throws on the other process once, and end its stream with the error', async () => {
      const log: { entry: string; event: any }[] = [];
      const hooks = recording(log);
      const evaluated: string[] = [];

      const { streamError, runId } = await run({
        handOff: true,
        failAfterFirst: false,
        agentConfig: process => ({
          defaultOptions: {
            maxSteps: 5,
            stopWhen: () => {
              evaluated.push(process);
              throw new Error('stop condition broke');
            },
          },
          runHooks: hooks('agent', process),
        }),
        streamOptions: {},
      });

      expect(evaluated).toEqual(['B']);
      expect(streamError?.message).toContain('stop condition broke');
      // The starting process is still there, so it settles the failed run and reports it.
      expect(log.map(({ entry }) => entry)).toEqual(['agent:onError@A']);
      expect(log[0]!.event).toMatchObject({ eventId: `${runId}:error`, error: { message: 'stop condition broke' } });
    });
  });
});
