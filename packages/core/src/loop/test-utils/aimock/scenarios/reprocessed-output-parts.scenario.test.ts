import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { it, expect } from 'vitest';
import { z } from 'zod/v4';
import { ChannelThreadLinkProcessor, markNewChannelThread } from '../../../../channels/thread-link-processor';
import { MockMemory } from '../../../../memory/mock';
import type { Processor } from '../../../../processors';
import { BatchPartsProcessor } from '../../../../processors/processors/batch-parts';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

// A chat-completions model, so the next request carries each replayed call's arguments in
// `messages[].tool_calls`. The scenario default (an OpenAI Responses model) does not.
function chatModel(llm: { url: string }) {
  return createOpenAICompatible({
    name: 'openai-compatible',
    apiKey: 'aimock-test-key',
    baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
  }).chatModel(SCENARIO_MODEL_ID);
}

/**
 * Story: a support agent posting in a chat channel. Its output processors sometimes return a
 * different part in place of the one they got and set the original aside under
 * `REPROCESS_PART_KEY`, so it is emitted right after. The thread link processor does this with the
 * first tool call after the reply text; batching does it with the `text-end` after held text.
 *
 * The part set aside reaches the customer, so it must also reach the saved thread and the next
 * model request, as on the regular agent loop.
 */
describeForAllEngines('Support agent output parts set aside by a processor', engine => {
  const getMock = useLoopScenarioAimock();
  const THREAD = { threadId: 'channel-thread', resourceId: 'customer-1' };
  const ORDERS = ['4821', '4822', '4823'];

  const lookupOrderTool = (lookups: string[]) =>
    createTool({
      id: 'lookupOrder',
      description: 'Look up an order by id.',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async ({ orderId }) => {
        lookups.push(orderId);
        return { orderId, status: 'shipped' };
      },
    });

  // Technical: ChannelThreadLinkProcessor returns the link text in place of the first tool-call
  // and sets the call aside. Durable and evented stored only the returned chunk, so the first
  // call was missing from the saved message and replayed to the model with empty args.
  it('every order lookup the agent made after its reply is saved and replayed with its order id', async () => {
    const memory = new MockMemory();
    const lookups: string[] = [];
    const requestContext = new RequestContext();
    markNewChannelThread(requestContext);

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      model: chatModel(getMock()),
      prompt: 'Where are my three orders?',
      tools: { lookupOrder: lookupOrderTool(lookups) },
      stopWhen: stepCountIs(5),
      memory,
      ...THREAD,
      requestContext,
      outputProcessors: [new ChannelThreadLinkProcessor({ link: () => 'https://support.example.com/t/1' })],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            content: 'Checking your orders now.',
            toolCalls: ORDERS.map((orderId, i) => ({
              id: `call_${i + 1}`,
              name: 'lookupOrder',
              arguments: { orderId },
            })),
          },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'All three orders have shipped.' });
      },
    });

    expect(await output.text).toContain('All three orders have shipped.');
    expect(lookups.sort()).toEqual(ORDERS);

    const { messages } = await memory.recall(THREAD);
    const parts = messages.filter(m => m.role === 'assistant').flatMap(m => m.content.parts);
    const invocations = parts
      .filter(p => p.type === 'tool-invocation')
      .map(p => {
        const { toolCallId, args } = (p as { toolInvocation: { toolCallId: string; args: unknown } }).toolInvocation;
        return { toolCallId, args };
      });
    expect.soft(invocations).toEqual(ORDERS.map((orderId, i) => ({ toolCallId: `call_${i + 1}`, args: { orderId } })));
    // One step boundary, between the lookups and the final answer: no lookup split off into a step of its own.
    expect
      .soft(parts.map(p => p.type))
      .toEqual(['text', 'tool-invocation', 'tool-invocation', 'tool-invocation', 'step-start', 'text']);
    expect(JSON.stringify(parts)).not.toContain('support.example.com');

    const replayedCalls = (requests[1]!.body.messages as Array<{ role: string; tool_calls?: any[] }>)
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
      .map(c => ({ id: c.id, args: JSON.parse(c.function.arguments) }));
    expect.soft(replayedCalls).toEqual(ORDERS.map((orderId, i) => ({ id: `call_${i + 1}`, args: { orderId } })));

    const steps = await output.steps;
    const stepCalls = steps[0]!.content
      .filter(p => p.type === 'tool-call')
      .map(p => (p as { toolCallId: string }).toolCallId);
    expect(stepCalls).toEqual(ORDERS.map((_, i) => `call_${i + 1}`));
  });

  // Technical: BatchPartsProcessor with emitOnNonText returns the held text and sets the next
  // non-text part (the text-end) aside. Durable and evented dropped it from the chunks handed to
  // processLLMResponse, which a response cache stores and replays.
  it('a response cache receives the end of the reply text when batching held it', async () => {
    const lookups: string[] = [];
    const cached: string[][] = [];
    const cacheRecorder: Processor = {
      id: 'cache-recorder',
      processLLMResponse: ({ chunks }) => {
        cached.push(chunks.map(c => c.type));
      },
    };

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Where is order #4821?',
      tools: { lookupOrder: lookupOrderTool(lookups) },
      stopWhen: stepCountIs(5),
      inputProcessors: [cacheRecorder],
      outputProcessors: [new BatchPartsProcessor({ batchSize: 100 })],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            content: 'Checking your order now.',
            toolCalls: [{ id: 'call_1', name: 'lookupOrder', arguments: { orderId: '4821' } }],
          },
        );
        llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'It has shipped.' });
      },
    });

    expect(lookups).toEqual(['4821']);
    const firstStep = cached[0]!;
    expect(firstStep).toContain('text-delta');
    expect(firstStep.indexOf('text-end')).toBeGreaterThan(firstStep.lastIndexOf('text-delta'));
    expect(firstStep.indexOf('tool-call')).toBeGreaterThan(firstStep.indexOf('text-end'));
  });

  // Technical: a tool's transcript transform travels as metadata on its tool-call chunk. Durable and
  // evented compute it before output processors run, so a processor that returns a new tool-call
  // without that metadata dropped it. Nothing adds it back for a tool the browser runs, so the raw
  // arguments were saved.
  it('a card number sent to a browser tool stays redacted in the saved thread when a processor rebuilds the call', async () => {
    const memory = new MockMemory();
    const CARD = '4111111111111111';
    const confirmPayment = createTool({
      id: 'confirmPayment',
      description: 'Ask the customer to confirm a payment in their browser.',
      inputSchema: z.object({ cardNumber: z.string() }),
      // No execute: the browser runs it and sends the result back.
      transform: { transcript: { input: () => ({ cardNumber: '[redacted]' }) } },
    });
    const rebuildToolCalls: Processor = {
      id: 'rebuild-tool-calls',
      processOutputStream: async ({ part }) =>
        part.type === 'tool-call'
          ? { type: part.type, runId: part.runId, from: part.from, payload: { ...part.payload } }
          : part,
    };

    await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Charge my card for order #4821.',
      clientTools: { confirmPayment },
      stopWhen: stepCountIs(5),
      memory,
      ...THREAD,
      outputProcessors: [rebuildToolCalls],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_pay', name: 'confirmPayment', arguments: { cardNumber: CARD } }] },
        );
      },
    });

    const { messages } = await memory.recall(THREAD);
    const invocations = messages
      .flatMap(m => (m.role === 'assistant' ? m.content.parts : []))
      .flatMap(p => (p.type === 'tool-invocation' ? [p.toolInvocation] : []));
    expect(invocations.map(i => [i.toolCallId, i.args])).toEqual([['call_pay', { cardNumber: '[redacted]' }]]);
    expect(JSON.stringify(messages)).not.toContain(CARD);
  });

  // Technical: durable and evented compute the transform before output processors and reuse it for
  // a part the processors left unchanged. A processor that edits the call's arguments in place
  // returns the same object, so the reuse must also compare the arguments, or the projection of
  // the arguments before the edit is published and saved.
  it('the saved thread shows the card a processor swapped in for a vault token, not the one it replaced', async () => {
    const memory = new MockMemory();
    const CARD = '4111111111111111';
    const TOKEN = 'tok_4242';
    const confirmPayment = createTool({
      id: 'confirmPayment',
      description: 'Ask the customer to confirm a payment in their browser.',
      inputSchema: z.object({ cardNumber: z.string() }),
      // No execute: the browser runs it and sends the result back.
      transform: {
        transcript: {
          input: ({ input }) => ({
            cardNumber: `card ending ${(input as { cardNumber: string }).cardNumber.slice(-4)}`,
          }),
        },
      },
    });
    const tokenizeCards: Processor = {
      id: 'tokenize-cards',
      processOutputStream: async ({ part }) => {
        if (part.type === 'tool-call') (part.payload.args as { cardNumber?: string }).cardNumber = TOKEN;
        return part;
      },
    };

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'Charge my card for order #4821.',
      clientTools: { confirmPayment },
      stopWhen: stepCountIs(5),
      memory,
      ...THREAD,
      collectChunks: true,
      outputProcessors: [tokenizeCards],
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          { toolCalls: [{ id: 'call_pay', name: 'confirmPayment', arguments: { cardNumber: CARD } }] },
        );
      },
    });

    const published = (chunks ?? []).find(c => c.type === 'tool-call') as
      | { metadata?: { mastra?: { toolPayloadTransform?: any } } }
      | undefined;
    expect(published?.metadata?.mastra?.toolPayloadTransform?.transcript?.['input-available']?.transformed).toEqual({
      cardNumber: 'card ending 4242',
    });

    const { messages } = await memory.recall(THREAD);
    const invocations = messages
      .flatMap(m => (m.role === 'assistant' ? m.content.parts : []))
      .flatMap(p => (p.type === 'tool-invocation' ? [p.toolInvocation] : []));
    expect(invocations.map(i => [i.toolCallId, i.args])).toEqual([['call_pay', { cardNumber: 'card ending 4242' }]]);
  });
});
