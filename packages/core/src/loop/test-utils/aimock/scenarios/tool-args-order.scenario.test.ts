import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
/**
 * @file Tool argument key order scenario test
 * @description A replayed tool call sends its arguments in the key order the model wrote them.
 */

import { expect, it } from 'vitest';
import { z } from 'zod';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';
import { createTool } from '../../../../tools';
import { MockMemory } from '../../../../memory';

// Not alphabetical, not the tool's schema order, and not the order Postgres jsonb would give.
const ARGUMENTS = '{"zip":"75001","options":{"units":"c","days":[{"to":2,"from":1}]},"city":"Paris"}';

const inputSchema = z.object({
  city: z.string(),
  options: z.object({ days: z.array(z.object({ from: z.number(), to: z.number() })), units: z.string() }),
  zip: z.string(),
});

// A Chat Completions model puts the arguments in every request. The scenario default, an OpenAI
// Responses model, sends a reference to the earlier call instead.
const chatModel = (llm: { url: string }) =>
  createOpenAICompatible({
    name: 'chat',
    apiKey: 'aimock-test-key',
    baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
  })('gpt-4o-mini');

const replayedArguments = (request: any) =>
  request.body.messages.flatMap((m: any) => (m.tool_calls ?? []).map((call: any) => call.function.arguments));

describeForAllEngines('Tool argument key order', engine => {
  const getMock = useLoopScenarioAimock();

  it.each(['runs', 'is approved'] as const)('replays the order the model wrote when the tool %s', async mode => {
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'call-weather', name: 'weather', arguments: ARGUMENTS }] },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Sunny.' });
    llm.on({ endpoint: 'chat', userMessage: 'Thanks' }, { content: 'Welcome.' });

    const { agent } = await createSharedAgent(llm, {
      engine,
      model: chatModel(llm),
      memory: new MockMemory(),
      tools: {
        weather: createTool({
          id: 'weather',
          description: 'Get the weather.',
          inputSchema,
          requireApproval: mode === 'is approved',
          execute: async () => ({ sky: 'clear' }),
        }),
      },
    });
    const memory = { thread: `order-${engine}-${mode}`, resource: 'user-1' };
    const first = await agent.generate('Weather in Paris?', { memory, maxSteps: 3 });
    if (mode === 'is approved') {
      expect(first.finishReason).toBe('suspended');
      await agent.approveToolCallGenerate({
        runId: first.runId!,
        toolCallId: first.suspendPayload!.toolCallId,
        memory,
        maxSteps: 3,
      } as any);
    }
    expect(replayedArguments(llm.getRequests().at(-1))).toEqual([ARGUMENTS]);

    await agent.generate('Thanks', { memory, maxSteps: 1 });
    expect(replayedArguments(llm.getRequests().at(-1))).toEqual([ARGUMENTS]);
  });

  it('streams the order, so an app that keeps the conversation can send it back', async () => {
    const llm = getMock();
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'call-weather', name: 'weather', arguments: ARGUMENTS }] },
    );
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Sunny.' });
    llm.on({ endpoint: 'chat', userMessage: 'Thanks' }, { content: 'Welcome.' });
    const { agent } = await createSharedAgent(llm, {
      engine,
      model: chatModel(llm),
      tools: {
        weather: createTool({
          id: 'weather',
          description: 'Get the weather.',
          inputSchema,
          execute: async () => ({ sky: 'clear' }),
        }),
      },
    });

    const stream: any = await agent.stream('Weather in Paris?', { maxSteps: 3 });
    const chunks: any[] = [];
    for await (const chunk of (stream.output ?? stream).fullStream) chunks.push(chunk);
    const { payload } = chunks.find(chunk => chunk.type === 'tool-call');

    await agent.generate(
      [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Weather in Paris?' }] },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-weather',
              toolCallId: payload.toolCallId,
              state: 'output-available',
              input: payload.args,
              output: { sky: 'clear' },
              callProviderMetadata: payload.providerMetadata,
            },
          ],
        },
        { id: 'user-2', role: 'user', parts: [{ type: 'text', text: 'Thanks' }] },
      ] as any,
      { maxSteps: 1 },
    );
    expect(replayedArguments(llm.getRequests().at(-1))).toEqual([ARGUMENTS]);
  });
});
