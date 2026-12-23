/**
 * AIMock Scenario: Callbacks from agent defaultOptions
 *
 * An agent can declare `onFinish` in its `defaultOptions`. Every engine must
 * honour it the way a user expects:
 * - with no call options, or `{}`, the default `onFinish` fires with the reply
 * - a call-time `onFinish` replaces the default one; the default never fires
 *
 * And `generate()` surfaces a provider failure to the caller: it rejects with
 * the provider's message instead of resolving an empty result.
 */

import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { AgentExecutionOptions } from '../../../../agent/agent.types';
import type { InputProcessor, OutputProcessor } from '../../../../processors';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  describeForAllEngines,
  isDurableEngineVariant,
  useLoopScenarioAimock,
} from '../aimock-scenario';

const REPLY = 'Default options reply.';
const THOUGHT = 'The lookup says ok.';
const lookupCall = { id: 'call_lookup', name: 'lookup', arguments: { query: 'alpha' } };
const thought = { type: 'reasoning', runId: 'the run', from: 'AGENT', id: 'string', itemId: 'string', text: THOUGHT };

function lookupTool() {
  return createTool({
    id: 'lookup',
    description: 'Look up a status.',
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => ({ status: `ok:${query}` }),
  });
}

const tokens = (usage: any) => ({
  inputTokens: usage?.inputTokens,
  outputTokens: usage?.outputTokens,
  totalTokens: usage?.totalTokens,
});
const toolCallView = (call: any) => ({
  toolCallId: call.payload.toolCallId,
  toolName: call.payload.toolName,
  args: call.payload.args,
});
const toolResultView = (result: any) => ({
  toolCallId: result.payload.toolCallId,
  toolName: result.payload.toolName,
  result: result.payload.result,
});
// Durable streams have always reported `version: "v3"`, whatever the model implements.
const modelView = (model: any) => ({ modelId: model?.modelId, provider: model?.provider });
const responseView = (response: any) => ({
  modelId: response?.modelId,
  roles: response?.messages?.map((message: any) => message.role),
});
// The ids are the provider's, which differ per response, so only their presence is compared.
const reasoningView = (step: any) =>
  step.reasoning.map((part: any) => ({
    type: part.type,
    runId: part.runId === step.runId ? 'the run' : part.runId,
    from: part.from,
    id: typeof part.payload?.id,
    itemId: typeof part.payload?.providerMetadata?.openai?.itemId,
    text: part.payload?.text,
  }));
const stepView = (step: any) => ({
  stepType: step.stepType,
  finishReason: step.finishReason,
  text: step.text,
  reasoningText: step.reasoningText,
  reasoning: reasoningView(step),
  toolCalls: step.toolCalls.map(toolCallView),
  toolResults: step.toolResults.map(toolResultView),
  usage: tokens(step.usage),
  response: responseView(step.response),
  model: modelView(step.model),
});
const finishView = (finish: any) => ({
  text: finish.text,
  finishReason: finish.finishReason,
  toolCalls: finish.toolCalls.map(toolCallView),
  toolResults: finish.toolResults.map(toolResultView),
  usage: tokens(finish.usage),
  totalUsage: tokens(finish.totalUsage),
  reasoningText: finish.reasoningText,
  reasoning: reasoningView(finish),
  steps: finish.steps.map((step: any) => ({
    text: step.text,
    reasoningText: step.reasoningText,
    reasoning: reasoningView({ ...step, runId: finish.runId }),
    finishReason: step.finishReason,
    toolCalls: step.toolCalls.map(toolCallView),
    usage: tokens(step.usage),
  })),
  messageRoles: finish.messages?.map((message: any) => message.role),
  response: responseView(finish.response),
  model: modelView(finish.model),
});

// The harness types defaultOptions narrowly (types.ts is owned by #27408) but forwards it verbatim to the Agent.
const onFinishDefaults = (onFinish: AgentExecutionOptions['onFinish']): AgentExecutionOptions => ({ onFinish });

describeForAllEngines('AIMock loop scenario: callbacks from defaultOptions', engine => {
  const getMock = useLoopScenarioAimock();

  async function streamToEnd(agent: any, ...args: unknown[]) {
    const result = await agent.stream('Hello.', ...args);
    const output = result.output ?? result;
    const text = await output.text;
    result.cleanup?.();
    return text;
  }

  for (const [label, args] of [
    ['no call options', []],
    ['empty call options', [{}]],
  ] as const) {
    it(`defaultOptions.onFinish fires with the reply when stream() gets ${label}`, async () => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: REPLY, usage: { input_tokens: 4, output_tokens: 6 } });
      const defaultOnFinish = vi.fn();
      const { agent } = await createSharedAgent(llm, { engine, defaultOptions: onFinishDefaults(defaultOnFinish) });

      expect(await streamToEnd(agent, ...args)).toBe(REPLY);

      await vi.waitFor(() => expect(defaultOnFinish).toHaveBeenCalledTimes(1));
      const finish = defaultOnFinish.mock.calls[0]![0];
      expect(finish.text).toBe(REPLY);
      expect(finish.finishReason).toBe('stop');
      expect(finish.usage).toMatchObject({ inputTokens: 4, outputTokens: 6, totalTokens: 10 });
    });
  }

  it('a call-time onFinish replaces defaultOptions.onFinish', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY });
    const defaultOnFinish = vi.fn();
    const callOnFinish = vi.fn();
    const { agent } = await createSharedAgent(llm, { engine, defaultOptions: onFinishDefaults(defaultOnFinish) });

    expect(await streamToEnd(agent, { onFinish: callOnFinish })).toBe(REPLY);

    await vi.waitFor(() => expect(callOnFinish).toHaveBeenCalledTimes(1));
    expect(callOnFinish.mock.calls[0]![0].text).toBe(REPLY);
    expect(defaultOnFinish).not.toHaveBeenCalled();
  });

  it("a call-time onFinish receives the run's reasoning", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY, reasoning: THOUGHT });
    const callOnFinish = vi.fn();
    const { agent } = await createSharedAgent(llm, { engine });

    const result = await agent.stream('Hello.', { onFinish: callOnFinish });
    const output = result.output ?? result;
    expect(await output.text).toBe(REPLY);
    result.cleanup?.();

    await vi.waitFor(() => expect(callOnFinish).toHaveBeenCalledTimes(1));
    const finish = callOnFinish.mock.calls[0]![0];
    expect(finish.reasoningText).toBe(THOUGHT);
    expect(reasoningView({ ...finish, runId: output.runId })).toEqual([thought]);
  });

  it('defaultOptions report callbacks receive the payload the regular loop builds', async () => {
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [lookupCall], usage: { input_tokens: 3, output_tokens: 5 } },
    );
    llm.on(
      { endpoint: 'chat', hasToolResult: true },
      { content: REPLY, reasoning: THOUGHT, usage: { input_tokens: 4, output_tokens: 6 } },
    );
    const steps: any[] = [];
    const finishes: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      defaultOptions: {
        maxSteps: 5,
        onStepFinish: (event: any) => void steps.push(event),
        onFinish: (event: any) => void finishes.push(event),
      } as AgentExecutionOptions,
    });

    expect(await streamToEnd(agent)).toBe(REPLY);

    await vi.waitFor(() => expect(finishes).toHaveLength(1));
    const lookupToolCall = { toolCallId: 'call_lookup', toolName: 'lookup', args: { query: 'alpha' } };
    const lookupToolResult = { toolCallId: 'call_lookup', toolName: 'lookup', result: { status: 'ok:alpha' } };
    const model = { modelId: 'gpt-4o-mini', provider: 'openai.responses' };
    expect(steps.map(stepView)).toEqual([
      {
        stepType: 'initial',
        finishReason: 'tool-calls',
        text: '',
        reasoningText: '',
        reasoning: [],
        toolCalls: [lookupToolCall],
        toolResults: [lookupToolResult],
        usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
        response: { modelId: 'gpt-4o-mini', roles: ['assistant', 'tool'] },
        model,
      },
      {
        stepType: 'tool-result',
        finishReason: 'stop',
        text: REPLY,
        reasoningText: THOUGHT,
        reasoning: [thought],
        toolCalls: [],
        toolResults: [],
        usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
        response: { modelId: 'gpt-4o-mini', roles: ['assistant', 'tool', 'assistant'] },
        model,
      },
    ]);
    expect(finishView(finishes[0])).toEqual({
      text: REPLY,
      finishReason: 'stop',
      toolCalls: [lookupToolCall],
      toolResults: [lookupToolResult],
      usage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 },
      totalUsage: { inputTokens: 7, outputTokens: 11, totalTokens: 18 },
      reasoningText: THOUGHT,
      reasoning: [thought],
      steps: [
        {
          text: '',
          reasoningText: '',
          reasoning: [],
          finishReason: 'tool-calls',
          toolCalls: [lookupToolCall],
          usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
        },
        {
          text: REPLY,
          reasoningText: THOUGHT,
          reasoning: [thought],
          finishReason: 'stop',
          toolCalls: [],
          usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 },
        },
      ],
      messageRoles: ['assistant', 'tool', 'assistant'],
      response: { modelId: 'gpt-4o-mini', roles: ['assistant', 'tool', 'assistant'] },
      model,
    });
    // Only the process running a durable step sets the event id, so it shows that process built the payload.
    const eventId = (suffix: string) => (isDurableEngineVariant(engine) ? expect.stringMatching(suffix) : undefined);
    expect(steps.map(step => step.eventId)).toEqual([eventId(':step:1$'), eventId(':step:2$')]);
    expect(finishes[0].eventId).toEqual(eventId(':finish$'));
  });

  it.runIf(isDurableEngineVariant(engine))(
    'keeps the reasoning a durable step stores for report callbacks out of the steps other code gets',
    async () => {
      const llm = getMock();
      llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [lookupCall], reasoning: THOUGHT });
      llm.on({ endpoint: 'chat', hasToolResult: true }, { content: REPLY, reasoning: THOUGHT });
      const handed: Record<string, any[]> = {
        processInputStep: [],
        processOutputStep: [],
        processOutputResult: [],
        stopWhen: [],
        finishChunk: [],
      };
      const stepReader: InputProcessor & OutputProcessor = {
        id: 'step-reader',
        processInputStep: async ({ steps }) => void handed.processInputStep!.push(...steps),
        processOutputStep: async ({ steps, messages }) => {
          handed.processOutputStep!.push(...steps);
          return messages;
        },
        processOutputResult: async ({ result, messages }) => {
          handed.processOutputResult!.push(...result.steps);
          return messages;
        },
      };
      const { agent } = await createSharedAgent(llm, {
        engine,
        tools: { lookup: lookupTool() },
        defaultOptions: {
          maxSteps: 5,
          inputProcessors: [stepReader],
          outputProcessors: [stepReader],
          stopWhen: ({ steps }: { steps: any[] }) => {
            handed.stopWhen!.push(...steps);
            return false;
          },
        } as AgentExecutionOptions,
      });

      const result = await agent.stream('Hello.');
      const output = result.output ?? result;
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'finish') handed.finishChunk!.push(...(chunk.payload.output?.steps ?? []));
      }
      result.cleanup?.();

      const withReportParts = (steps: any[]) => steps.filter(step => 'reasoning' in step || 'sources' in step).length;
      expect(
        Object.fromEntries(
          Object.entries(handed).map(([to, steps]) => [
            to,
            { steps: steps.length > 0, withReportParts: withReportParts(steps) },
          ]),
        ),
      ).toEqual(Object.fromEntries(Object.keys(handed).map(to => [to, { steps: true, withReportParts: 0 }])));
    },
  );

  it('defaultOptions report callbacks receive tool results as the stream emitted them, after output processors', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [lookupCall] });
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: REPLY });
    const redact: OutputProcessor = {
      id: 'redact-lookup',
      processOutputStream: async ({ part }) =>
        part.type === 'tool-result' ? { ...part, payload: { ...part.payload, result: '[redacted]' } } : part,
    };
    const steps: any[] = [];
    const finishes: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      defaultOptions: {
        maxSteps: 5,
        outputProcessors: [redact],
        onStepFinish: (event: any) => void steps.push(event),
        onFinish: (event: any) => void finishes.push(event),
      } as AgentExecutionOptions,
    });

    expect(await streamToEnd(agent)).toBe(REPLY);

    await vi.waitFor(() => expect(finishes).toHaveLength(1));
    const redacted = [{ toolCallId: 'call_lookup', toolName: 'lookup', result: '[redacted]' }];
    expect(steps[0].toolResults.map(toolResultView)).toEqual(redacted);
    expect(finishes[0].toolResults.map(toolResultView)).toEqual(redacted);
  });

  it("defaultOptions report callbacks keep a retried step's reasoning, as the regular loop does", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { toolCalls: [lookupCall] });
    llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Draft.', reasoning: THOUGHT });
    llm.on({ endpoint: 'chat', sequenceIndex: 2 }, { content: REPLY });
    // The rejected draft follows a tool step, so the run's last response message is that step's.
    const rejectFirstDraft: OutputProcessor = {
      id: 'reject-first-draft',
      processOutputStep: async ({ abort, retryCount, text, messageList }) => {
        if (retryCount === 0 && text === 'Draft.') abort('Try again.', { retry: true });
        return messageList;
      },
    };
    const steps: any[] = [];
    const finishes: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      defaultOptions: {
        maxSteps: 5,
        maxProcessorRetries: 1,
        outputProcessors: [rejectFirstDraft],
        onStepFinish: (event: any) => void steps.push(event),
        onFinish: (event: any) => void finishes.push(event),
      } as AgentExecutionOptions,
    });

    expect(await streamToEnd(agent)).toBe(REPLY);

    await vi.waitFor(() => expect(finishes).toHaveLength(1));
    const view = (step: any, runId: string) => ({
      finishReason: step.finishReason,
      text: step.text,
      reasoningText: step.reasoningText,
      reasoning: reasoningView({ ...step, runId }),
    });
    const expected = [
      { finishReason: 'tool-calls', text: '', reasoningText: '', reasoning: [] },
      { finishReason: 'retry', text: '', reasoningText: THOUGHT, reasoning: [thought] },
      { finishReason: 'stop', text: REPLY, reasoningText: '', reasoning: [] },
    ];
    expect(steps.map(step => view(step, step.runId))).toEqual(expected);
    expect(steps.map(step => step.response.timestamp)).toEqual(expected.map(() => expect.any(Date)));
    expect(finishes[0].steps.map((step: any) => view(step, finishes[0].runId))).toEqual(expected);
    // The retried attempt was rolled back, so neither callback reports content for it.
    expect([steps[1].content, finishes[0].steps[1].content]).toEqual([[], []]);
  });

  const blockReply: OutputProcessor = {
    id: 'block-reply',
    processOutputStream: async ({ part, abort }) => {
      if (part.type === 'text-delta') abort('Blocked.');
      return part;
    },
  };
  const rejectResponse: InputProcessor = {
    id: 'reject-response',
    processLLMResponse: async ({ abort }) => {
      abort('Rejected.');
    },
  };
  it.each([
    ['an output processor blocked mid-stream', { outputProcessors: [blockReply] }, {}],
    ['processLLMResponse rejected', {}, { inputProcessors: [rejectResponse] }],
  ] as const)('defaultOptions.onFinish keeps the reasoning of a step %s', async (_, defaults, agentConfig) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: REPLY, reasoning: THOUGHT });
    const finishes: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      ...agentConfig,
      defaultOptions: {
        ...defaults,
        onFinish: (event: any) => void finishes.push(event),
      } as AgentExecutionOptions,
    });

    await streamToEnd(agent);

    await vi.waitFor(() => expect(finishes).toHaveLength(1));
    const steps = finishes[0].steps.map((step: any) => ({
      finishReason: step.finishReason,
      reasoningText: step.reasoningText,
      reasoning: reasoningView({ ...step, runId: finishes[0].runId }),
    }));
    // The regular loop reports no step for a blocked response; a durable run reports the step it ran.
    expect(steps).toEqual(
      isDurableEngineVariant(engine)
        ? [{ finishReason: 'tripwire', reasoningText: THOUGHT, reasoning: [thought] }]
        : [],
    );
  });

  it('defaultOptions.onAbort keeps the reasoning of a step aborted mid-stream', async () => {
    const llm = getMock();
    // Slowed down so the abort lands after the reasoning and while the reply is still arriving.
    llm.on({ endpoint: 'chat' }, { content: REPLY, reasoning: THOUGHT }, { chunkSize: 4, latency: 30 });
    const aborts: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      defaultOptions: { onAbort: (event: any) => void aborts.push(event) } as AgentExecutionOptions,
    });

    const controller = new AbortController();
    const result = await agent.stream('Hello.', { abortSignal: controller.signal });
    const output = result.output ?? result;
    try {
      for await (const chunk of output.fullStream) {
        if (chunk.type === 'text-delta') controller.abort();
      }
    } catch {
      // Durable streams can reject with AbortError after the abort chunk.
    }
    result.cleanup?.();

    await vi.waitFor(() => expect(aborts).toHaveLength(1));
    const steps = aborts[0].steps.map((step: any) => ({
      finishReason: step.finishReason,
      reasoningText: step.reasoningText,
      reasoning: reasoningView({ ...step, runId: output.runId }),
    }));
    // The regular loop reports only the steps completed before the abort; a durable run also reports the aborted one.
    expect(steps).toEqual(
      isDurableEngineVariant(engine) ? [{ finishReason: 'abort', reasoningText: THOUGHT, reasoning: [thought] }] : [],
    );
  });

  it('defaultOptions.onError fires once with the provider error', async () => {
    const llm = getMock();
    llm.on(
      { endpoint: 'chat' },
      { error: { message: 'Bad request', type: 'invalid_request_error', code: 'bad_request' }, status: 400 },
    );
    const errors: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      errorProcessors: [{ id: 'no-retry', processAPIError: async () => ({ retry: false }) }],
      defaultOptions: { onError: (event: any) => void errors.push(event) } as AgentExecutionOptions,
    });

    const result = await agent.stream('Hello.');
    await result.consumeStream?.();
    result.cleanup?.();

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].error).toBeInstanceOf(Error);
    expect(errors[0].error.message).toContain('Bad request');
    expect(errors[0].eventId).toEqual(isDurableEngineVariant(engine) ? expect.stringMatching(':error$') : undefined);
  });

  it('defaultOptions.onError receives the error an output processor threw on a tool result, with no fields added', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [lookupCall] });
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: REPLY });
    const rejectResult: OutputProcessor = {
      id: 'reject-lookup-result',
      processOutputStream: async ({ part }) => {
        if (part.type === 'tool-result') throw new Error('Lookup result rejected');
        return part;
      },
    };
    const errors: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      tools: { lookup: lookupTool() },
      defaultOptions: {
        maxSteps: 5,
        outputProcessors: [rejectResult],
        onError: (event: any) => void errors.push(event),
      } as AgentExecutionOptions,
    });

    const result = await agent.stream('Look up alpha.');
    await result.consumeStream?.();
    result.cleanup?.();

    // On Inngest the run's own workflow reports it, after the iteration's workflow ended the stream.
    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 5_000 });
    expect(errors[0].error).toBeInstanceOf(Error);
    expect(errors[0].error.message).toContain('Lookup result rejected');
    expect(Object.keys(errors[0].error)).not.toContain('mastraRunUsage');
  });

  it('generate() rejects with the provider error message', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { error: { message: 'model exploded', type: 'invalid_request_error' }, status: 400 });
    const { agent } = await createSharedAgent(llm, { engine });

    await expect(agent.generate('Go.', { maxSteps: 2 })).rejects.toThrow(/model exploded/);
    expect(llm.getRequests()[0]!.body!.messages.at(-1)).toMatchObject({ role: 'user', content: 'Go.' });
  });
});
