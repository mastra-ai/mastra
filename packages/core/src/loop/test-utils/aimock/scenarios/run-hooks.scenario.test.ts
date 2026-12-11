import { stepCountIs } from '@internal/ai-sdk-v5';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { RunHooks } from '../../../../agent';
import { noopLogger } from '../../../../logger';
import { ConsoleLogger } from '../../../../logger/default-logger';
import { MockMemory } from '../../../../memory/mock';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  describeForAllEngines,
  runApprovalScenario,
  runLoopScenario,
  useLoopScenarioAimock,
} from '../aimock-scenario';

/**
 * An app bills tokens and shows run status from `runHooks` set on the Agent and on Mastra. Unlike
 * the callbacks passed to `stream()`, run hooks are configuration, so every process that runs a
 * step of the run calls them (COR-1727). These scenarios pin what the hooks report and when.
 */

const lookupCall = { id: 'call_lookup', name: 'lookup', arguments: { query: 'alpha' } };
const ANSWER = 'Alpha is fine.';
const LONG_REPLY = 'Alpha is fine, and here is a long explanation that the user cancels before it finishes.';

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
      'call:onFinish after 6 hook events',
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
    expect(sequence(log)).toEqual(['agent:onStepFinish', 'agent:onStepFinish', 'agent:onFinish']);
    expect(log[2]!.event.totalUsage).toEqual({ inputTokens: 7, outputTokens: 11, totalTokens: 18 });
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

  it('report a run that fails outside a model call once, with the error', async () => {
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
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0].error.message).toContain('stop condition broke');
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
    expect(sequence(log)).toEqual(['agent:onSuspend', 'agent:onStepFinish', 'agent:onStepFinish', 'agent:onFinish']);
    expect(log[0]!.event).toMatchObject({ toolCallId: 'call_lookup', toolName: 'lookup', kind: 'approval' });
    // The step that asked for approval finishes once its tool ran, so the totals span the suspension.
    expect(log[3]!.event.totalUsage).toEqual({ inputTokens: 7, outputTokens: 11, totalTokens: 18 });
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
  }, 30_000);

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
    expect(sequence(log)).toEqual([
      'agent:onStepFinish',
      'agent:onSuspend',
      'agent:onStepFinish',
      'agent:onStepFinish',
      'agent:onFinish',
    ]);
    expect(log.filter(entry => entry.hook !== 'onSuspend').map(entry => entry.event.totalUsage)).toEqual([
      { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
      { inputTokens: 8, outputTokens: 12, totalTokens: 20 },
      { inputTokens: 8, outputTokens: 12, totalTokens: 20 },
    ]);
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
      expect(failingFinish).toHaveBeenCalledTimes(3);
      expect(sequence(log)).toEqual(['mastra:onStepFinish', 'mastra:onFinish']);
      expect(callFinish).toHaveBeenCalledTimes(1);
      const logged = errors.flatMap(spy => spy.mock.calls).map(([message]) => message);
      expect(logged).toContain('Run hook onFinish failed 3 times; the run continues without it');
    } finally {
      errors.forEach(spy => spy.mockRestore());
    }
  });
});
