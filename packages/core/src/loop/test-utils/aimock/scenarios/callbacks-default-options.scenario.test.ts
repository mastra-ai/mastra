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
import type { OutputProcessor } from '../../../../processors';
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

  it("defaultOptions.onStepFinish keeps a retried step's reasoning, as the regular loop does", async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: 'Draft.', reasoning: THOUGHT });
    llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: REPLY });
    const rejectFirstDraft: OutputProcessor = {
      id: 'reject-first-draft',
      processOutputStep: async ({ abort, retryCount, messageList }) => {
        if (retryCount === 0) abort('Try again.', { retry: true });
        return messageList;
      },
    };
    const steps: any[] = [];
    const { agent } = await createSharedAgent(llm, {
      engine,
      defaultOptions: {
        maxProcessorRetries: 1,
        outputProcessors: [rejectFirstDraft],
        onStepFinish: (event: any) => void steps.push(event),
      } as AgentExecutionOptions,
    });

    expect(await streamToEnd(agent)).toBe(REPLY);

    await vi.waitFor(() => expect(steps).toHaveLength(2));
    expect(
      steps.map(step => ({
        finishReason: step.finishReason,
        text: step.text,
        content: step.content.map((part: any) => part.type),
        reasoningText: step.reasoningText,
        reasoning: reasoningView(step),
      })),
    ).toEqual([
      { finishReason: 'retry', text: '', content: [], reasoningText: THOUGHT, reasoning: [thought] },
      { finishReason: 'stop', text: REPLY, content: ['text'], reasoningText: '', reasoning: [] },
    ]);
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

  it('generate() rejects with the provider error message', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { error: { message: 'model exploded', type: 'invalid_request_error' }, status: 400 });
    const { agent } = await createSharedAgent(llm, { engine });

    await expect(agent.generate('Go.', { maxSteps: 2 })).rejects.toThrow(/model exploded/);
    expect(llm.getRequests()[0]!.body!.messages.at(-1)).toMatchObject({ role: 'user', content: 'Go.' });
  });
});
