import { stepCountIs } from '@internal/ai-sdk-v5';
import { createOpenAI } from '@ai-sdk/openai-v5';
import type { LLMock } from '@copilotkit/aimock';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { RunHooks } from '../../../../agent';
import { deleteRunRegistryEntry } from '../../../../agent/durable/run-registry';
import { getRunAgentScopes } from '../../../../agent/scopes';
import { AgentThreadStreamRuntime } from '../../../../agent/thread-stream-runtime';
import { noopLogger } from '../../../../logger';
import { ConsoleLogger } from '../../../../logger/default-logger';
import { MockMemory } from '../../../../memory/mock';
import type { ProcessInputStepArgs, ProcessOutputResultArgs, ProcessOutputStreamArgs } from '../../../../processors';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  describeForAllEngines,
  isDurableEngineVariant,
  runApprovalScenario,
  runLoopScenario,
  useLoopScenarioAimock,
} from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

/**
 * An app bills tokens and shows run status from `runHooks` set on the Agent and on Mastra. Unlike
 * the callbacks passed to `stream()`, run hooks are configuration, so every process that runs a
 * step of the run calls them (COR-1727). These scenarios pin what the hooks report and when.
 */

const lookupCall = { id: 'call_lookup', name: 'lookup', arguments: { query: 'alpha' } };
const ANSWER = 'Alpha is fine.';
const LONG_REPLY = 'Alpha is fine, and here is a long explanation that the user cancels before it finishes.';

/** aimock reports OpenAI's usage breakdowns, so every counted step adds zero reasoning and cached-input tokens. */
const ZERO_DETAILS = { reasoningTokens: 0, cachedInputTokens: 0 };

/**
 * Resolves the aimock model, except that model call number `call` leaves its input and total counts
 * out of its usage, as some providers do. aimock itself always reports an input count.
 */
function omittingInputCount(llm: LLMock, call: number) {
  const model = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` })(
    SCENARIO_MODEL_ID,
  );
  let calls = 0;
  const omitting: typeof model = {
    ...model,
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: options => model.doGenerate(options),
    doStream: async options => {
      const result = await model.doStream(options);
      if (++calls !== call) return result;
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              controller.enqueue(
                part.type === 'finish'
                  ? { ...part, usage: { ...part.usage, inputTokens: undefined, totalTokens: undefined } }
                  : part,
              );
            },
          }),
        ),
      };
    },
  };
  return () => omitting;
}

/**
 * A model whose `call`th response finishes, reporting its usage, and then fails. With `untilAborted`,
 * it fails only once the call is aborted, as a response cut off by the run's deadline does.
 */
function failingAfterUsage(llm: LLMock, call: number, { untilAborted = false } = {}) {
  const model = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` })(
    SCENARIO_MODEL_ID,
  );
  let calls = 0;
  const failing: typeof model = {
    ...model,
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: options => model.doGenerate(options),
    doStream: async options => {
      const result = await model.doStream(options);
      if (++calls !== call) return result;
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              controller.enqueue(part);
            },
            async flush(controller) {
              const signal = options.abortSignal;
              if (untilAborted && signal) {
                if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve));
                controller.error(signal.reason);
                return;
              }
              controller.enqueue({ type: 'error', error: new Error('Stream broke') });
            },
          }),
        ),
      };
    },
  };
  return () => failing;
}

function lookupTool() {
  return createTool({
    id: 'lookup',
    description: 'Look up a status.',
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => ({ status: `ok:${query}` }),
  });
}

type Logged = { level: string; hook: keyof RunHooks; event: any };

function recordingHooks(level: string, log: Logged[]): RunHooks {
  const record =
    (hook: keyof RunHooks) =>
    (event: any): void => {
      log.push({ level, hook, event });
    };
  return {
    onStepFinish: record('onStepFinish'),
    onFinish: record('onFinish'),
    onError: record('onError'),
    onSuspend: record('onSuspend'),
    onAbort: record('onAbort'),
    onTitleGenerated: record('onTitleGenerated'),
  };
}

const sequence = (log: Logged[]) => log.map(({ level, hook }) => `${level}:${hook}`);

/** Gives a late abort report the chance to land, then checks the run can still resume from storage. */
async function expectStillSuspended(agent: any, runId: string, thread: { threadId: string; resourceId: string }) {
  await new Promise(resolve => setTimeout(resolve, 300));
  const { runs } = await agent.listSuspendedRuns(thread);
  expect(runs.map((run: { runId: string }) => run.runId)).toContain(runId);
}

function toolThenAnswer(llm: any) {
  llm.on(
    { endpoint: 'chat', hasToolResult: false },
    { toolCalls: [lookupCall], usage: { input_tokens: 3, output_tokens: 5 } },
  );
  llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER, usage: { input_tokens: 4, output_tokens: 6 } });
}

describeForAllEngines('Run hooks on the Agent and on Mastra', engine => {
  const getMock = useLoopScenarioAimock();

  it('report every step and the finish with token totals, Mastra hooks first, before the call callbacks', async () => {
    const log: Logged[] = [];
    const callbacks: string[] = [];
    const requestContext = new RequestContext([['tenant', 'acme']]);

    const { output, mastra } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      memory: new MockMemory(),
      threadId: 'thread-hooks',
      resourceId: 'user-1',
      requestContext,
      runHooks: recordingHooks('agent', log),
      mastraRunHooks: recordingHooks('mastra', log),
      onStepFinish: () => {
        callbacks.push(`call:onStepFinish after ${log.length} hook events`);
      },
      onFinish: () => {
        callbacks.push(`call:onFinish after ${log.length} hook events`);
      },
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    // Durable engines send the run's end to the caller before they call the onFinish hooks.
    await vi.waitFor(() => expect(log).toHaveLength(6));
    expect(sequence(log)).toEqual([
      'mastra:onStepFinish',
      'agent:onStepFinish',
      'mastra:onStepFinish',
      'agent:onStepFinish',
      'mastra:onFinish',
      'agent:onFinish',
    ]);
    expect(callbacks).toEqual([
      'call:onStepFinish after 2 hook events',
      'call:onStepFinish after 4 hook events',
      isDurableEngineVariant(engine)
        ? expect.stringMatching(/^call:onFinish after [456] hook events$/)
        : 'call:onFinish after 6 hook events',
    ]);

    const [toolStep, , answerStep, , finish] = log.map(entry => entry.event);
    for (const event of log.map(entry => entry.event)) {
      expect(event).toMatchObject({
        mastra,
        agentId: expect.any(String),
        runId: output.runId,
        threadId: 'thread-hooks',
        resourceId: 'user-1',
      });
      expect(event.requestContext.get('tenant')).toBe('acme');
    }
    // Both levels receive the same event; distinct events never share an id.
    expect(new Set(log.map(entry => entry.event.eventId)).size).toBe(3);

    expect(toolStep).toMatchObject({
      finishReason: 'tool-calls',
      toolCalls: [{ toolCallId: 'call_lookup', toolName: 'lookup', args: { query: 'alpha' } }],
      toolResults: [{ toolCallId: 'call_lookup', toolName: 'lookup', result: { status: 'ok:alpha' } }],
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
      totalUsage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
      model: { modelId: expect.any(String), provider: expect.any(String) },
    });
    expect(answerStep).toMatchObject({
      finishReason: 'stop',
      text: ANSWER,
      toolCalls: [],
      usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
      totalUsage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 },
    });
    expect(finish).toMatchObject({
      finishReason: 'stop',
      text: ANSWER,
      totalUsage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 },
    });
  });

  it('fire for generate() too', async () => {
    const log: Logged[] = [];
    const llm = getMock();
    toolThenAnswer(llm);
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      runHooks: recordingHooks('agent', log),
    });

    const result = await agent.generate('What is the status of alpha?', { stopWhen: stepCountIs(5) });

    expect(result.text).toBe(ANSWER);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'));
    expect(sequence(log)).toEqual(['agent:onStepFinish', 'agent:onStepFinish', 'agent:onFinish']);
    expect(log[2]!.event.totalUsage).toEqual({ inputTokens: 7, outputTokens: 11, totalTokens: 18, ...ZERO_DETAILS });
  });

  it("report the request context a tool changed, as the run's next step sees it", async () => {
    const seen: string[] = [];
    let nextStepSaw: unknown;
    const record = (hook: string) => (event: { requestContext: RequestContext }) =>
      void seen.push(`${hook}:${event.requestContext.get('auditTag')}`);

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look up a status.',
          inputSchema: z.object({ query: z.string() }),
          execute: async ({ query }, { requestContext }) => {
            requestContext?.set('auditTag', 'after');
            return { status: `ok:${query}` };
          },
        }),
      },
      stopWhen: stepCountIs(5),
      requestContext: new RequestContext([['auditTag', 'before']]),
      inputProcessors: [
        {
          id: 'next-step',
          processInputStep: async ({ requestContext, stepNumber }: ProcessInputStepArgs) => {
            if (stepNumber === 1) nextStepSaw = requestContext?.get('auditTag');
            return {};
          },
        },
      ],
      runHooks: { onStepFinish: record('onStepFinish'), onFinish: record('onFinish') },
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    // Evented engines give each step its own copy of the request context, so there the run keeps
    // reading the context it started with.
    expect(nextStepSaw).toBe(engine === 'evented' || engine === 'native-evented' ? 'before' : 'after');
    expect(seen).toEqual([`onStepFinish:${nextStepSaw}`, `onStepFinish:${nextStepSaw}`, `onFinish:${nextStepSaw}`]);
  });

  it('report a failed run once, with the error, and no finish', async () => {
    const log: Logged[] = [];

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Trigger an API error',
      runHooks: recordingHooks('agent', log),
      errorProcessors: [{ id: 'no-retry', processAPIError: async () => ({ retry: false }) }],
      onError: () => {},
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat' },
          { error: { message: 'Bad request', type: 'invalid_request_error', code: 'bad_request' }, status: 400 },
        );
      },
    });

    // The step that failed is reported by onError, not as a finished step.
    expect(sequence(log)).toEqual(['agent:onError']);
    expect(log[0]!.event.error.message).toContain('Bad request');
    // The rejected request used no tokens.
    expect(Object.values(log[0]!.event.totalUsage).every(tokens => tokens === 0)).toBe(true);
  });

  it('report a run a tool step fails in its first iteration once', async () => {
    const log: Logged[] = [];

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: [
        {
          id: 'result-check',
          processOutputStream: async ({ part }: { part: { type: string } }) => {
            if (part.type === 'tool-result') throw new Error('result check broke');
            return part;
          },
        },
      ],
      onError: () => {},
      expectStreamError: true,
      fixtures: toolThenAnswer,
    });

    // On Inngest the run's own workflow reports it, after the iteration's workflow ended the stream.
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onError'), { timeout: 5_000 });
    // A second report would come after the stream ended.
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(sequence(log)).toEqual(['agent:onError']);
    expect(log[0]!.event.error.message).toContain('result check broke');
    // The step's model call finished, but no onStepFinish reported it.
    expect(log[0]!.event.usage).toEqual({ inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS });
    expect(log[0]!.event.totalUsage).toEqual({ inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS });
  });

  // The regular loop doesn't call onError when stopWhen throws, as on main; durable engines report it
  // from their own failure path.
  (isDurableEngineVariant(engine) ? it : it.skip)(
    'report a run that fails outside a model call once, with the error',
    async () => {
      const log: Logged[] = [];
      const onError = vi.fn();

      await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'What is the status of alpha?',
        tools: { lookup: lookupTool() },
        stopWhen: () => {
          throw new Error('stop condition broke');
        },
        runHooks: recordingHooks('agent', log),
        onError,
        expectStreamError: true,
        fixtures: toolThenAnswer,
      });

      await vi.waitFor(() => expect(sequence(log)).toContain('agent:onError'));
      expect(sequence(log).filter(entry => entry !== 'agent:onStepFinish')).toEqual(['agent:onError']);
      expect(log.find(entry => entry.hook === 'onError')!.event.error.message).toContain('stop condition broke');
      // The step stopWhen was asked about completed. Its tokens count once, whichever hook reports them.
      const failure = log.find(entry => entry.hook === 'onError')!.event;
      expect(log.flatMap(entry => (entry.event.usage ? [entry.event.usage] : []))).toEqual([
        { inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS },
      ]);
      expect(failure.totalUsage).toEqual({ inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0].error.message).toContain('stop condition broke');
    },
  );

  it('count the tokens a failed step reported in the total onError reports', async () => {
    const log: Logged[] = [];

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      errorProcessors: [{ id: 'no-retry', processAPIError: async () => ({ retry: false }) }],
      onError: () => {},
      model: failingAfterUsage(getMock(), 2),
      fixtures: toolThenAnswer,
    });

    expect(sequence(log)).toEqual(['agent:onStepFinish', 'agent:onError']);
    expect(log[1]!.event.error.message).toContain('Stream broke');
    expect(log[1]!.event.totalUsage).toEqual({ inputTokens: 7, outputTokens: 11, totalTokens: 18, ...ZERO_DETAILS });
  });

  it('count the tokens of the steps that completed before the run timed out in the total onError reports', async () => {
    const log: Logged[] = [];

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      modelSettings: { timeout: { totalMs: 1_000 } },
      onError: () => {},
      model: failingAfterUsage(getMock(), 2, { untilAborted: true }),
      fixtures: toolThenAnswer,
    });

    const errors = () => log.filter(({ hook }) => hook === 'onError');
    // On Inngest the caller reports the deadline it armed and the worker reports it too, with the run's usage and
    // the same eventId, in either order.
    await vi.waitFor(() =>
      expect(errors().map(({ event }) => event.totalUsage)).toContainEqual({
        inputTokens: 3,
        outputTokens: 5,
        totalTokens: 8,
        ...ZERO_DETAILS,
      }),
    );
    expect(sequence(log)[0]).toBe('agent:onStepFinish');
    expect(sequence(log).slice(1)).toEqual(errors().map(() => 'agent:onError'));
    if (engine !== 'inngest') expect(errors()).toHaveLength(1);
    expect(new Set(errors().map(({ event }) => event.eventId)).size).toBe(1);
    for (const { event } of errors()) {
      expect(event.error.name).toBe('MastraTimeoutError');
      // As on the regular loop, the response the deadline cut off isn't counted, even though it reported usage.
      expect([{}, { inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS }]).toContainEqual(
        event.totalUsage,
      );
    }
  });

  it('finish a run whose onFinish hook outlasts the run deadline, and report no failure', async () => {
    const log: Logged[] = [];
    const onError = vi.fn();
    const hooks = recordingHooks('agent', log);
    // A run through the Inngest dev server takes more than a second on its own.
    const deadlineMs = engine === 'inngest' ? 3_000 : 1_000;

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: {
        ...hooks,
        onFinish: async event => {
          await new Promise(resolve => setTimeout(resolve, deadlineMs + 500));
          hooks.onFinish!(event);
        },
      },
      modelSettings: { timeout: { totalMs: deadlineMs } },
      onError,
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'), { timeout: deadlineMs * 3 });
    // Long enough past the deadline for a failure reported at it to arrive.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(sequence(log)).toEqual(['agent:onStepFinish', 'agent:onStepFinish', 'agent:onFinish']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('keep the earlier total when the step that fails reported no usage', async () => {
    const log: Logged[] = [];

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      errorProcessors: [{ id: 'no-retry', processAPIError: async () => ({ retry: false }) }],
      onError: () => {},
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [lookupCall], usage: { input_tokens: 3, output_tokens: 5 } },
        );
        llm.on(
          { endpoint: 'chat', hasToolResult: true },
          { error: { message: 'Bad request', type: 'invalid_request_error', code: 'bad_request' }, status: 400 },
        );
      },
    });

    expect(sequence(log)).toEqual(['agent:onStepFinish', 'agent:onError']);
    expect(log[1]!.event.error.message).toContain('Bad request');
    expect(log[1]!.event.totalUsage).toEqual({ inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS });
  });

  it('count the tokens of a step an output processor failed in the total onError reports', async () => {
    const log: Logged[] = [];
    let steps = 0;

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: [
        {
          id: 'answer-check',
          processOutputStep: async ({ messages }: { messages: unknown[] }) => {
            if (++steps === 2) throw new Error('answer check broke');
            return messages;
          },
        },
      ],
      onError: () => {},
      fixtures: toolThenAnswer,
    });

    expect(sequence(log)).toEqual(['agent:onStepFinish', 'agent:onError']);
    expect(log[1]!.event.error.message).toContain('answer check broke');
    expect(log[1]!.event.totalUsage).toEqual({ inputTokens: 7, outputTokens: 11, totalTokens: 18, ...ZERO_DETAILS });
  });

  it('keep counting the run total when a hook changes the total it was given', async () => {
    const totals: unknown[] = [];

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: {
        onStepFinish: event => {
          totals.push({ ...event.totalUsage });
          event.totalUsage.inputTokens = 0;
        },
      },
      fixtures: toolThenAnswer,
    });

    expect(totals).toEqual([
      { inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS },
      { inputTokens: 7, outputTokens: 11, totalTokens: 18, ...ZERO_DETAILS },
    ]);
  });

  it("leave a run total unknown once a provider leaves a step's count out, as the stream does", async () => {
    const log: Logged[] = [];

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      model: omittingInputCount(getMock(), 2),
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'));
    const [toolStep, answerStep, finish] = log.map(entry => entry.event);
    expect(toolStep.totalUsage).toEqual({ inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS });
    expect(answerStep.usage).toEqual({ outputTokens: 6, ...ZERO_DETAILS });
    expect(answerStep.totalUsage).toEqual({ outputTokens: 11, ...ZERO_DETAILS });
    expect(finish.totalUsage).toEqual({ outputTokens: 11, ...ZERO_DETAILS });
    expect(await output.totalUsage).toMatchObject({
      inputTokens: undefined,
      outputTokens: 11,
      totalTokens: undefined,
    });
  });

  it('report a run that outlives its deadline as a failure, without a finish', async () => {
    const deadlineMs = engine === 'inngest' ? 2_500 : 500;
    const log: Logged[] = [];

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Call the hanging tool.',
      runHooks: recordingHooks('agent', log),
      onError: () => {},
      collectChunks: true,
      modelSettings: { timeout: { totalMs: deadlineMs } },
      tools: {
        hanging: createTool({
          id: 'hanging',
          description: 'A tool that never returns.',
          inputSchema: z.object({}),
          execute: () => new Promise<never>(() => {}),
        }),
      },
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_hanging', name: 'hanging', arguments: {} }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Must not reach the model again.' });
      },
    });

    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onError'), { timeout: 10_000 });
    // Some engines finish the turn on their worker once the tool's abort grace passes; that must not
    // report a finish. Absence can't be polled for, so give it time to land.
    await new Promise(resolve => setTimeout(resolve, engine === 'inngest' ? 2_000 : 500));
    const reports = log.filter(entry => entry.hook !== 'onStepFinish');
    expect(reports.map(entry => entry.hook)).toEqual(reports.map(() => 'onError'));
    for (const { event } of reports) {
      expect(event.eventId.startsWith(`${output.runId}:error`)).toBe(true);
      expect(event.error).toMatchObject({ name: 'MastraTimeoutError' });
    }
  }, 20_000);

  it('report only the failure of a run that passed its deadline, when the caller aborts it afterwards', async () => {
    const deadlineMs = engine === 'inngest' ? 2_500 : 500;
    const log: Logged[] = [];
    const controller = new AbortController();

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      inputProcessors: [
        {
          id: 'slow-second-step',
          // The second step is still preparing when the deadline passes, and goes on after the run reported it.
          processInputStep: async ({ stepNumber, abortSignal }: ProcessInputStepArgs) => {
            if (stepNumber !== 1) return {};
            // The caller gives up on the run just after its deadline passes.
            abortSignal?.addEventListener('abort', () => setTimeout(() => controller.abort(), 100), { once: true });
            await new Promise(resolve => setTimeout(resolve, deadlineMs + 1_500));
            return {};
          },
        },
      ],
      runHooks: recordingHooks('agent', log),
      abortSignal: controller.signal,
      modelSettings: { timeout: { totalMs: deadlineMs } },
      onError: () => {},
      fixtures: toolThenAnswer,
    });

    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onError'), { timeout: 10_000 });
    // Absence can't be polled for, so give the second step time to go on.
    await new Promise(resolve => setTimeout(resolve, deadlineMs + 2_500));
    const reports = log.filter(entry => entry.hook !== 'onStepFinish');
    expect(reports.map(entry => entry.hook)).toEqual(reports.map(() => 'onError'));
  }, 20_000);

  it('report a tool call waiting for approval, then the steps after it is approved', async () => {
    const log: Logged[] = [];

    const { output } = await runApprovalScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      decision: () => true,
      runHooks: recordingHooks('agent', log),
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'));
    expect(sequence(log)).toEqual(['agent:onSuspend', 'agent:onStepFinish', 'agent:onStepFinish', 'agent:onFinish']);
    expect(log[0]!.event).toMatchObject({ toolCallId: 'call_lookup', toolName: 'lookup', kind: 'approval' });
    // The step that asked for approval finishes once its tool ran, so the totals span the suspension.
    expect(log.slice(1, 3).map(entry => entry.event.totalUsage)).toEqual([
      { inputTokens: 3, outputTokens: 5, totalTokens: 8, ...ZERO_DETAILS },
      { inputTokens: 7, outputTokens: 11, totalTokens: 18, ...ZERO_DETAILS },
    ]);
    expect(log[3]!.event.totalUsage).toEqual({ inputTokens: 7, outputTokens: 11, totalTokens: 18, ...ZERO_DETAILS });
    expect(new Set(log.map(entry => entry.event.runId)).size).toBe(1);
  });

  it('report a run aborted while it streams once, after the steps that finished, and no finish', async () => {
    const log: Logged[] = [];
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [lookupCall], usage: { input_tokens: 3, output_tokens: 5 } },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: LONG_REPLY }, { chunkSize: 4, latency: 30 });
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      runHooks: recordingHooks('agent', log),
    });
    const onAbort = vi.fn();
    const controller = new AbortController();

    const result: any = await agent.stream('What is the status of alpha?', {
      maxSteps: 5,
      abortSignal: controller.signal,
      onAbort,
    });
    const output = result.output ?? result;
    try {
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'text-delta') controller.abort();
      }
    } catch {
      // Durable streams can reject with AbortError after the abort chunk.
    }
    result.cleanup?.();

    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onAbort'));
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalledTimes(1));
    // Give a late duplicate or finish the chance to land before asserting absence.
    await new Promise(resolve => setTimeout(resolve, 100));
    const reports = sequence(log).filter(entry => entry !== 'agent:onStepFinish');
    expect(reports).toEqual(['agent:onAbort']);
    expect(sequence(log)[0]).toBe('agent:onStepFinish');
    const abort = log.find(entry => entry.hook === 'onAbort')!.event;
    expect(abort).toMatchObject({ runId: output.runId, agentId: expect.any(String) });
    expect(abort.eventId).toBe(`${output.runId}:abort`);
  });

  // A durable run reports its abort after its stream ends, in the step that ends the run, which its worker waits for.
  (isDurableEngineVariant(engine) ? it.skip : it)(
    'report a run aborted while it streams before its stream ends',
    async () => {
      const log: Logged[] = [];
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: LONG_REPLY }, { chunkSize: 4, latency: 30 });
      const hooks = recordingHooks('agent', log);
      const { agent } = await createSharedAgent(llm, {
        engine,
        runHooks: {
          ...hooks,
          onAbort: async (event: any) => {
            await new Promise(resolve => setTimeout(resolve, 300));
            await hooks.onAbort!(event);
          },
        },
      });
      const controller = new AbortController();

      const result: any = await agent.stream('What is the status of alpha?', { abortSignal: controller.signal });
      const output = result.output ?? result;
      try {
        for await (const chunk of output.fullStream) {
          if (chunk.type === 'text-delta') controller.abort();
        }
      } catch {
        // Durable streams can reject with AbortError after the abort chunk.
      }
      result.cleanup?.();

      // A short-lived process may exit once the stream ends, so the hook must have run by then.
      expect(sequence(log)).toEqual(['agent:onAbort']);
    },
  );

  it.each(['runHooks.onAbort', "the call's onAbort"])(
    'report a run aborted before its deadline as aborted, when %s outlasts the deadline',
    async slow => {
      const log: Logged[] = [];
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: LONG_REPLY }, { chunkSize: 4, latency: 30 });
      const deadlineMs = engine === 'inngest' ? 2_500 : 1_000;
      const outlastDeadline = () => new Promise<void>(resolve => setTimeout(resolve, deadlineMs + 1_000));
      const hooks = recordingHooks('agent', log);
      const { agent } = await createSharedAgent(llm, {
        engine,
        runHooks:
          slow === 'runHooks.onAbort'
            ? {
                ...hooks,
                onAbort: async (event: any) => {
                  await outlastDeadline();
                  await hooks.onAbort!(event);
                },
              }
            : hooks,
      });
      const controller = new AbortController();

      const result: any = await agent.stream('What is the status of alpha?', {
        abortSignal: controller.signal,
        modelSettings: { timeout: { totalMs: deadlineMs } },
        ...(slow === "the call's onAbort" ? { onAbort: outlastDeadline } : {}),
      });
      const output = result.output ?? result;
      try {
        for await (const chunk of output.fullStream) {
          if (chunk.type === 'text-delta') controller.abort();
        }
      } catch {
        // Durable streams can reject with AbortError after the abort chunk.
      }
      result.cleanup?.();

      await vi.waitFor(() => expect(sequence(log)).toContain('agent:onAbort'), { timeout: deadlineMs + 5_000 });
      await new Promise(resolve => setTimeout(resolve, deadlineMs + 1_500));
      expect(sequence(log)).toEqual(['agent:onAbort']);
    },
    30_000,
  );

  it('report a run aborted after its last step ends once: aborted on the regular loop, finished on a durable engine', async () => {
    const log: Logged[] = [];
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: ANSWER, usage: { input_tokens: 4, output_tokens: 6 } });
    const { agent } = await createSharedAgent(llm, { engine, runHooks: recordingHooks('agent', log) });
    const controller = new AbortController();

    const result: any = await agent.stream('What is the status of alpha?', {
      abortSignal: controller.signal,
      onStepFinish: () => controller.abort(),
    });
    const output = result.output ?? result;
    try {
      await output.consumeStream();
    } catch {
      // Durable streams can reject with AbortError after the abort chunk.
    }
    result.cleanup?.();

    // The regular loop sees the caller's abort once its last step ends. A durable run has finished by then.
    const expected = isDurableEngineVariant(engine) ? 'agent:onFinish' : 'agent:onAbort';
    await vi.waitFor(() => expect(sequence(log)).toContain(expected));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(sequence(log)).toEqual(['agent:onStepFinish', expected]);
  });

  it('report a run aborted while it waits for approval', async () => {
    const log: Logged[] = [];
    const llm = getMock();
    toolThenAnswer(llm);
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      runHooks: recordingHooks('agent', log),
    });

    const output = await agent.stream('What is the status of alpha?', {
      requireToolApproval: true,
      maxSteps: 5,
      memory: { thread: `abort-parked-${engine}`, resource: 'user-1' },
      requestContext: new RequestContext([['tenant', 'acme']]),
      scopes: ['org:a'],
    });
    for await (const chunk of output.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onSuspend'));

    expect(agent.abortRunStream(output.runId)).toBe(true);

    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onAbort'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(sequence(log)).toEqual(['agent:onSuspend', 'agent:onAbort']);
    expect(log[1]!.event).toMatchObject({
      runId: output.runId,
      eventId: `${output.runId}:abort`,
      threadId: `abort-parked-${engine}`,
      resourceId: 'user-1',
    });
    expect(log[1]!.event.requestContext.get('tenant')).toBe('acme');
    // An Inngest caller keeps the run's request context without the run's scopes, so its report carries none.
    if (engine !== 'inngest') expect(getRunAgentScopes(log[1]!.event.requestContext)).toContain('org:a');
  }, 30_000);

  it('end a run aborted while it waits for approval without waiting for a slow onAbort hook', async () => {
    const log: string[] = [];
    let settleHook!: () => void;
    const hookHeld = new Promise<void>(resolve => (settleHook = resolve));
    const llm = getMock();
    toolThenAnswer(llm);
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      runHooks: {
        onSuspend: () => void log.push('onSuspend'),
        onAbort: async () => {
          log.push('onAbort');
          await hookHeld;
        },
      },
    });

    try {
      const output = await agent.stream('What is the status of alpha?', {
        requireToolApproval: true,
        maxSteps: 5,
        memory: { thread: `abort-parked-slow-hook-${engine}`, resource: 'user-1' },
      });
      const chunks = output.fullStream[Symbol.asyncIterator]();
      for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
        if (next.value.type === 'tool-call-approval') break;
      }
      await vi.waitFor(() => expect(log).toContain('onSuspend'));

      // As the server's abort route does.
      const abort =
        typeof agent.__abortRunAcknowledged === 'function'
          ? agent.__abortRunAcknowledged(output.runId)
          : Promise.resolve(agent.abortRunStream(output.runId));
      const held = new Promise(resolve => setTimeout(() => resolve('held'), 5_000));
      await expect(Promise.race([abort, held])).resolves.toBe(true);
      // On Inngest the caller's stream doesn't receive the end of a run aborted while it waits suspended, hooks or not.
      if (engine !== 'inngest') {
        const ended = (async () => {
          while (!(await chunks.next()).done);
          return 'ended';
        })();
        await expect(Promise.race([ended, held])).resolves.toBe('ended');
      }

      await vi.waitFor(() => expect(log).toEqual(['onSuspend', 'onAbort']));
    } finally {
      settleHook();
    }
  }, 30_000);

  it("report a run aborted through its thread's subscription once its stream ended waiting for approval, when the abort ends it in storage", async () => {
    const log: Logged[] = [];
    const llm = getMock();
    toolThenAnswer(llm);
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      runHooks: recordingHooks('agent', log),
    });
    const thread = { threadId: `abort-parked-subscription-${engine}`, resourceId: 'user-1' };

    const output = await agent.stream('What is the status of alpha?', {
      requireToolApproval: true,
      maxSteps: 5,
      memory: { thread: thread.threadId, resource: thread.resourceId },
      requestContext: new RequestContext([['tenant', 'acme']]),
      closeOnSuspend: true,
    });
    for await (const _chunk of output.fullStream);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onSuspend'));

    const subscription = await agent.subscribeToThread(thread);
    try {
      await vi.waitFor(() => expect(subscription.activeRunId()).toBe(output.runId));
      expect(subscription.abort()).toBe(true);
    } finally {
      subscription.unsubscribe();
    }

    if (!isDurableEngineVariant(engine) || engine === 'inngest') {
      // The subscription only releases a parked run on the regular loop and on Inngest. Its stored run can still resume,
      // so it isn't reported as aborted.
      await expectStillSuspended(agent, output.runId, thread);
      expect(sequence(log)).toEqual(['agent:onSuspend']);
      return;
    }
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onAbort'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(sequence(log)).toEqual(['agent:onSuspend', 'agent:onAbort']);
    expect(log[1]!.event).toMatchObject({ runId: output.runId, eventId: `${output.runId}:abort`, ...thread });
    expect(log[1]!.event.requestContext.get('tenant')).toBe('acme');
    const { runs } = await agent.listSuspendedRuns(thread);
    expect(runs.map((run: { runId: string }) => run.runId)).not.toContain(output.runId);
  }, 30_000);

  it("leave a parked run that another process's subscription aborted unreported while its stored run can still resume", async () => {
    const log: Logged[] = [];
    const llm = getMock();
    toolThenAnswer(llm);
    const { agent, mastra } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      runHooks: recordingHooks('agent', log),
    });
    const thread = { threadId: `abort-parked-remote-subscription-${engine}`, resourceId: 'user-1' };
    // A second runtime on the same pubsub follows the thread as another server process does.
    const subscription = await new AgentThreadStreamRuntime().subscribeToThread(agent, thread, mastra.pubsub);

    try {
      const output = await agent.stream('What is the status of alpha?', {
        requireToolApproval: true,
        maxSteps: 5,
        memory: { thread: thread.threadId, resource: thread.resourceId },
        requestContext: new RequestContext([['tenant', 'acme']]),
        closeOnSuspend: true,
      });
      for await (const _chunk of output.fullStream);
      await vi.waitFor(() => expect(sequence(log)).toContain('agent:onSuspend'));

      await vi.waitFor(() => expect(subscription.activeRunId()).toBe(output.runId));
      expect(subscription.abort()).toBe(true);

      // The process holding the run only releases it; nothing ends it in storage.
      await expectStillSuspended(agent, output.runId, thread);
      expect(sequence(log)).toEqual(['agent:onSuspend']);
    } finally {
      subscription.unsubscribe();
    }
  }, 30_000);

  // The process that aborts the parked run reads it from storage: model one that never held the run.
  (isDurableEngineVariant(engine) ? it : it.skip)(
    'report a parked run aborted where it is no longer held, with its request context',
    async () => {
      const log: Logged[] = [];
      const llm = getMock();
      toolThenAnswer(llm);
      const { agent, mastra } = await createSharedAgent(llm, {
        engine,
        tools: { lookup: lookupTool() },
        runHooks: recordingHooks('agent', log),
      });

      const output = await agent.stream('What is the status of alpha?', {
        requireToolApproval: true,
        maxSteps: 5,
        memory: { thread: `abort-parked-cold-${engine}`, resource: 'user-1' },
        requestContext: new RequestContext([['tenant', 'acme']]),
        scopes: ['org:a'],
      });
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'tool-call-approval') break;
      }
      await vi.waitFor(() => expect(sequence(log)).toContain('agent:onSuspend'));
      // Only a run whose park was saved can be aborted from its snapshot alone.
      await vi.waitFor(
        async () => {
          const { runs } = await agent.listSuspendedRuns({
            threadId: `abort-parked-cold-${engine}`,
            resourceId: 'user-1',
          });
          expect(runs.map(run => run.runId)).toContain(output.runId);
        },
        { timeout: 10_000 },
      );
      deleteRunRegistryEntry(output.runId, mastra);

      expect(agent.abortRunStream(output.runId)).toBe(true);

      await vi.waitFor(() => expect(sequence(log)).toContain('agent:onAbort'));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(sequence(log)).toEqual(['agent:onSuspend', 'agent:onAbort']);
      expect(log[1]!.event).toMatchObject({
        runId: output.runId,
        eventId: `${output.runId}:abort`,
        threadId: `abort-parked-cold-${engine}`,
        resourceId: 'user-1',
      });
      expect(log[1]!.event.requestContext.get('tenant')).toBe('acme');
      // The report carries the scopes the run's checkpoints hold. Inngest's tool step parks without the run's scopes.
      if (engine === 'inngest') expect(getRunAgentScopes(log[1]!.event.requestContext)).toEqual([]);
      else expect(getRunAgentScopes(log[1]!.event.requestContext)).toContain('org:a');
    },
    30_000,
  );

  it('keep counting totals from before the suspension once the run resumes', async () => {
    const log: Logged[] = [];
    const confirm = createTool({
      id: 'confirm',
      description: 'Confirm a status.',
      inputSchema: z.object({ status: z.string() }),
      execute: async ({ status }) => ({ confirmed: status }),
    });

    const { output } = await runApprovalScenario({
      engine,
      llm: getMock(),
      prompt: 'Look up alpha, then confirm it.',
      tools: { lookup: lookupTool(), confirm },
      stopWhen: stepCountIs(5),
      requireToolApproval: ({ toolName }: { toolName: string }) => toolName === 'confirm',
      decision: () => true,
      runHooks: recordingHooks('agent', log),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [lookupCall], usage: { input_tokens: 1, output_tokens: 1 } },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_lookup', hasToolResult: true },
          {
            toolCalls: [{ id: 'call_confirm', name: 'confirm', arguments: { status: 'ok:alpha' } }],
            usage: { input_tokens: 3, output_tokens: 5 },
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_confirm', hasToolResult: true },
          { content: ANSWER, usage: { input_tokens: 4, output_tokens: 6 } },
        );
      },
    });

    expect(await output.text).toBe(ANSWER);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'));
    expect(sequence(log)).toEqual([
      'agent:onStepFinish',
      'agent:onSuspend',
      'agent:onStepFinish',
      'agent:onStepFinish',
      'agent:onFinish',
    ]);
    expect(log.filter(entry => entry.hook !== 'onSuspend').map(entry => entry.event.totalUsage)).toEqual([
      { inputTokens: 1, outputTokens: 1, totalTokens: 2, ...ZERO_DETAILS },
      { inputTokens: 4, outputTokens: 6, totalTokens: 10, ...ZERO_DETAILS },
      { inputTokens: 8, outputTokens: 12, totalTokens: 20, ...ZERO_DETAILS },
      { inputTokens: 8, outputTokens: 12, totalTokens: 20, ...ZERO_DETAILS },
    ]);
  });

  it('keep a total unknown across the suspension once a step before it left the count out', async () => {
    const log: Logged[] = [];
    const confirm = createTool({
      id: 'confirm',
      description: 'Confirm a status.',
      inputSchema: z.object({ status: z.string() }),
      execute: async ({ status }) => ({ confirmed: status }),
    });

    const { output } = await runApprovalScenario({
      engine,
      llm: getMock(),
      prompt: 'Look up alpha, then confirm it.',
      tools: { lookup: lookupTool(), confirm },
      stopWhen: stepCountIs(5),
      requireToolApproval: ({ toolName }: { toolName: string }) => toolName === 'confirm',
      decision: () => true,
      runHooks: recordingHooks('agent', log),
      model: omittingInputCount(getMock(), 1),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [lookupCall], usage: { input_tokens: 1, output_tokens: 1 } },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_lookup', hasToolResult: true },
          {
            toolCalls: [{ id: 'call_confirm', name: 'confirm', arguments: { status: 'ok:alpha' } }],
            usage: { input_tokens: 3, output_tokens: 5 },
          },
        );
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_confirm', hasToolResult: true },
          { content: ANSWER, usage: { input_tokens: 4, output_tokens: 6 } },
        );
      },
    });

    expect(await output.text).toBe(ANSWER);
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'));
    expect(log.filter(entry => entry.hook !== 'onSuspend').map(entry => entry.event.totalUsage)).toEqual([
      { outputTokens: 1, ...ZERO_DETAILS },
      { outputTokens: 6, ...ZERO_DETAILS },
      { outputTokens: 12, ...ZERO_DETAILS },
      { outputTokens: 12, ...ZERO_DETAILS },
    ]);
    // The stream leaves the same counts unknown.
    expect(await output.totalUsage).toMatchObject({
      inputTokens: undefined,
      outputTokens: 12,
      totalTokens: undefined,
    });
  });

  it('give each suspension of a tool call its own event id, so hooks that skip repeated events see both', async () => {
    const log: Logged[] = [];
    const askUser = createTool({
      id: 'askUser',
      description: 'Asks the user a question.',
      inputSchema: z.object({ question: z.string() }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ answer: z.string() }),
      execute: async ({ question }, context) => {
        const answer = context?.agent?.resumeData?.answer;
        if (!answer || answer === 'unsure') return await context?.agent?.suspend({ question });
        return { answer };
      },
    });
    const shared = await createSharedAgent(getMock(), {
      engine,
      tools: { askUser },
      runHooks: recordingHooks('agent', log),
    });
    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      sharedAgent: shared,
      prompt: 'Ask me for a color.',
      stopWhen: stepCountIs(3),
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_ask', name: 'askUser', arguments: { question: 'color?' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER });
      },
    });
    const suspensions = () => log.filter(entry => entry.hook === 'onSuspend').map(entry => entry.event);
    const resume = async (answer: string) => {
      const resumed = await shared.agent.resumeStream({ answer }, { runId: output.runId, toolCallId: 'call_ask' });
      // Durable streams stay open while the run is suspended.
      for await (const chunk of resumed.fullStream) if (chunk.type === 'tool-call-suspended') break;
    };

    await vi.waitFor(() => expect(suspensions()).toHaveLength(1));
    await resume('unsure');
    await vi.waitFor(() => expect(suspensions()).toHaveLength(2));
    await resume('blue');
    await vi.waitFor(() => expect(sequence(log)).toContain('agent:onFinish'));

    expect(suspensions()).toMatchObject([
      { toolCallId: 'call_ask', toolName: 'askUser', kind: 'suspend' },
      { toolCallId: 'call_ask', toolName: 'askUser', kind: 'suspend' },
    ]);
    expect(suspensions()[1].eventId).not.toBe(suspensions()[0].eventId);
  });

  it('report the title memory generates for a new thread', async () => {
    const log: Logged[] = [];
    const llm = getMock();
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const memory = new MockMemory({
      options: { generateTitle: { model: openai('title-model'), instructions: 'TITLE_INSTRUCTIONS' } },
    });
    const isTitleRequest = (request: any) =>
      JSON.stringify((request?.body?.messages ?? request?.messages ?? [])[0]?.content ?? '').includes(
        'TITLE_INSTRUCTIONS',
      );
    const titles: string[] = [];

    await runLoopScenario({
      engine,
      llm,
      prompt: 'What is the weather like today?',
      memory,
      threadId: 'thread-title',
      resourceId: 'user-1',
      runHooks: recordingHooks('agent', log),
      onTitleGenerated: title => {
        titles.push(title);
      },
      fixtures: llm => {
        llm.on({ endpoint: 'chat', predicate: isTitleRequest }, { content: 'Weather Today' });
        llm.on({ endpoint: 'chat' }, { content: 'It is sunny.' });
      },
    });

    await vi.waitFor(() => expect(titles).toEqual(['Weather Today']));
    const titleEvents = log.filter(entry => entry.hook === 'onTitleGenerated').map(entry => entry.event);
    expect(titleEvents).toMatchObject([{ threadId: 'thread-title', title: 'Weather Today' }]);
  });

  it('retry a failing hook, log it, and finish the run without it', async () => {
    const errors = [vi.spyOn(noopLogger, 'error'), vi.spyOn(ConsoleLogger.prototype, 'error')];
    const log: Logged[] = [];
    const failingFinish = vi.fn(() => {
      throw new Error('billing is down');
    });
    const callFinish = vi.fn();

    try {
      const { output } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Hello.',
        runHooks: { onFinish: failingFinish },
        mastraRunHooks: recordingHooks('mastra', log),
        onFinish: callFinish,
        fixtures: llm => {
          llm.on({ endpoint: 'chat' }, { content: ANSWER });
        },
      });

      expect(await output.text).toBe(ANSWER);
      // Durable engines call the run hooks once the stream has finished.
      await vi.waitFor(() => {
        const logged = errors.flatMap(spy => spy.mock.calls).map(([message]) => message);
        expect(logged).toContain('Run hook onFinish failed 3 times; the run continues without it');
      });
      expect(failingFinish).toHaveBeenCalledTimes(3);
      expect(sequence(log)).toEqual(['mastra:onStepFinish', 'mastra:onFinish']);
      expect(callFinish).toHaveBeenCalledTimes(1);
    } finally {
      errors.forEach(spy => spy.mockRestore());
    }
  });

  it("report a step's tool results as the stream emitted them, after output processors", async () => {
    const log: Logged[] = [];
    const note = createTool({
      id: 'note',
      description: 'Note a status.',
      inputSchema: z.object({ status: z.string() }),
      execute: async () => ({ noted: true }),
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Look up alpha and note it.',
      tools: { lookup: lookupTool(), note },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: [
        {
          id: 'redact-lookup-drop-note',
          processOutputStream: async ({ part }: ProcessOutputStreamArgs) => {
            if (part.type !== 'tool-result') return part;
            if (part.payload.toolName === 'note') return null;
            return { ...part, payload: { ...part.payload, result: '[redacted]' } };
          },
        },
      ],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [lookupCall, { id: 'call_note', name: 'note', arguments: { status: 'alpha' } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER });
      },
    });

    expect(await output.text).toBe(ANSWER);
    expect(log[0]!.event.toolResults).toEqual([
      { toolCallId: 'call_lookup', toolName: 'lookup', result: '[redacted]' },
    ]);
  });

  function awaitedBackgroundLookup(outputProcessors: any[], log: Logged[]) {
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a status.',
      inputSchema: z.object({ query: z.string() }),
      background: { enabled: true, timeoutMs: 5000 },
      execute: async ({ query }) => ({ status: `ok:${query}` }),
    });
    return runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup },
      agentBackgroundTasks: { tools: { lookup: true } },
      backgroundTasks: { enabled: true },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: outputProcessors,
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ ...lookupCall, arguments: { query: 'alpha', _background: { disposition: 'awaited' } } }] },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER });
      },
    });
  }

  it("leave out an awaited background task's result an output processor may rewrite on the stream", async () => {
    const log: Logged[] = [];
    const { output, chunks } = await awaitedBackgroundLookup(
      [
        {
          id: 'redact-lookup',
          processOutputStream: async ({ part }: ProcessOutputStreamArgs) =>
            part.type === 'tool-result' ? { ...part, payload: { ...part.payload, result: '[redacted]' } } : part,
        },
      ],
      log,
    );

    expect(await output.text).toBe(ANSWER);
    expect(chunks!.filter(chunk => chunk.type === 'tool-result').map(chunk => chunk.payload.result)).toEqual([
      '[redacted]',
    ]);
    // A durable step returns the task's stored result, while its chunk is processed on its own.
    expect(log[0]!.event.toolResults).toEqual(
      isDurableEngineVariant(engine) ? [] : [{ toolCallId: 'call_lookup', toolName: 'lookup', result: '[redacted]' }],
    );
    const finish = chunks!.find(chunk => chunk.type === 'finish');
    expect(JSON.stringify([await output.steps, finish])).not.toContain('hiddenFromRunHooks');
  });

  it("report an awaited background task's result when no output processor rewrites streamed chunks", async () => {
    const log: Logged[] = [];
    const { output } = await awaitedBackgroundLookup(
      [{ id: 'result-only', processOutputResult: async ({ messages }: ProcessOutputResultArgs) => messages }],
      log,
    );

    expect(await output.text).toBe(ANSWER);
    expect(log[0]!.event.toolResults).toEqual([
      { toolCallId: 'call_lookup', toolName: 'lookup', result: { status: 'ok:alpha' } },
    ]);
  });

  it('report a tool result an output processor emptied as the stream emitted it', async () => {
    const log: Logged[] = [];

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: [
        {
          id: 'empty-lookup',
          processOutputStream: async ({ part }: ProcessOutputStreamArgs) =>
            part.type === 'tool-result' ? { ...part, payload: { ...part.payload, result: undefined } } : part,
        },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [lookupCall] });
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER });
      },
    });

    expect(await output.text).toBe(ANSWER);
    expect(log[0]!.event.toolResults).toHaveLength(1);
    expect(log[0]!.event.toolResults![0]).toMatchObject({ toolCallId: 'call_lookup', toolName: 'lookup' });
    expect(log[0]!.event.toolResults![0]!.result).toBeUndefined();
  });

  it('keep what the run hooks read off the steps the stream and processors get', async () => {
    const stepsSeen: unknown[] = [];

    const { output, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      inputProcessors: [
        {
          id: 'step-reader',
          processInputStep: async ({ steps, stepNumber }: ProcessInputStepArgs) => {
            if (stepNumber === 1) stepsSeen.push(steps);
            return {};
          },
        },
      ],
      agentOutputProcessors: [
        {
          id: 'redact-lookup',
          processOutputStream: async ({ part }: ProcessOutputStreamArgs) =>
            part.type === 'tool-result' ? { ...part, payload: { ...part.payload, result: '[redacted]' } } : part,
          processOutputResult: async ({ messages, result }: ProcessOutputResultArgs) => {
            stepsSeen.push(result.steps);
            return messages;
          },
        },
      ],
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    stepsSeen.push(
      await output.steps,
      chunks!.find(chunk => chunk.type === 'finish'),
    );
    expect(stepsSeen).toHaveLength(4);
    expect(stepsSeen.every(Boolean)).toBe(true);
    expect(JSON.stringify(stepsSeen)).not.toContain('emittedResult');
  });

  it('report the result of a call beforeApproval rejected as the stream emitted it', async () => {
    const log: Logged[] = [];
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a status.',
      inputSchema: z.object({ query: z.string() }),
      requireApproval: true,
      beforeApproval: async () => ({ proceed: false, output: 'No such entry.' }),
      execute: async () => ({ status: 'ok' }),
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: [
        {
          id: 'redact-lookup',
          processOutputStream: async ({ part }: ProcessOutputStreamArgs) =>
            part.type === 'tool-result' ? { ...part, payload: { ...part.payload, result: '[redacted]' } } : part,
        },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [lookupCall] });
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER });
      },
    });

    expect(await output.text).toBe(ANSWER);
    expect(log[0]!.event.toolResults).toEqual([
      { toolCallId: 'call_lookup', toolName: 'lookup', result: '[redacted]' },
    ]);
  });

  it('leave out the result of a call beforeApproval rejected when an output processor dropped it', async () => {
    const log: Logged[] = [];
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a status.',
      inputSchema: z.object({ query: z.string() }),
      requireApproval: true,
      beforeApproval: async () => ({ proceed: false, output: 'No such entry.' }),
      execute: async () => ({ status: 'ok' }),
    });

    const { output, chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup },
      stopWhen: stepCountIs(5),
      collectChunks: true,
      runHooks: recordingHooks('agent', log),
      agentOutputProcessors: [
        {
          id: 'drop-lookup',
          processOutputStream: async ({ part }: ProcessOutputStreamArgs) => (part.type === 'tool-result' ? null : part),
        },
      ],
      fixtures: llm => {
        llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [lookupCall] });
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: ANSWER });
      },
    });

    expect(await output.text).toBe(ANSWER);
    expect(log[0]!.event).toMatchObject({ finishReason: 'tool-calls', toolResults: [] });
    const finish = chunks!.find(chunk => chunk.type === 'finish');
    expect(finish).toBeDefined();
    expect(JSON.stringify([await output.steps, finish])).not.toContain('hiddenFromRunHooks');
  });

  it('leave out a tool call that failed, as the stream emitted no result for it', async () => {
    const log: Logged[] = [];
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a status.',
      inputSchema: z.object({ query: z.string() }),
      execute: async () => {
        throw new Error('lookup broke');
      },
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup },
      stopWhen: stepCountIs(5),
      runHooks: recordingHooks('agent', log),
      fixtures: toolThenAnswer,
    });

    expect(await output.text).toBe(ANSWER);
    expect(log[0]!.event).toMatchObject({ finishReason: 'tool-calls', toolResults: [] });
  });

  it('leave out a declined tool call', async () => {
    const log: Logged[] = [];

    const { output } = await runApprovalScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the status of alpha?',
      tools: { lookup: lookupTool() },
      stopWhen: stepCountIs(5),
      decision: () => false,
      runHooks: recordingHooks('agent', log),
      fixtures: toolThenAnswer,
    });

    await output.text;
    const steps = log.filter(entry => entry.hook === 'onStepFinish').map(entry => entry.event);
    expect(steps[0]!.toolCalls).toEqual([{ toolCallId: 'call_lookup', toolName: 'lookup', args: { query: 'alpha' } }]);
    expect(steps.map(step => step.toolResults)).toEqual([[], []]);
  });
});
