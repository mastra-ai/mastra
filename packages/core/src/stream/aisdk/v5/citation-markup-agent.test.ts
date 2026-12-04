import { createOpenAI } from '@ai-sdk/openai-v6';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../../../agent';
import { MockMemory } from '../../../memory/mock';
import { createTool } from '../../../tools';

const marker = '\uE200cite\uE202turn0search0\uE201';

it('preserves sources and argument keys while cleaning a Responses API replay (#29316)', async () => {
  const key = `label${marker}`;
  const argumentsJson = JSON.stringify({ label: `first${marker}`, [key]: `second${marker}` });
  const expected = { label: 'first', [key]: 'second' };
  const fn = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'reply', arguments: '' };
  const msg = { type: 'message', id: 'msg_1' };
  const url = 'https://example.com/paris';
  const item = (stage: 'added' | 'done', value: object) => ({
    type: `response.output_item.${stage}`,
    output_index: 0,
    item: value,
  });
  const argsDelta = (delta: string) => ({
    type: 'response.function_call_arguments.delta',
    output_index: 0,
    item_id: fn.id,
    delta,
  });
  const textDelta = (delta: string) => ({ type: 'response.output_text.delta', item_id: msg.id, delta });
  const responses = [
    [
      item('added', fn),
      argsDelta(argumentsJson.slice(0, argumentsJson.indexOf(key) + 9)),
      argsDelta(argumentsJson.slice(argumentsJson.indexOf(key) + 9)),
      item('done', { ...fn, arguments: argumentsJson, status: 'completed' }),
    ],
    [
      item('added', msg),
      textDelta(`Paris${marker.slice(0, 5)}`),
      {
        type: 'response.output_text.annotation.added',
        annotation: { type: 'url_citation', start_index: 0, end_index: 5, title: 'Paris', url },
      },
      textDelta(`${marker.slice(5)}.`),
      item('done', msg),
    ],
  ];
  const openai = createOpenAI({
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      const { input } = JSON.parse(String(init?.body));
      const hasToolOutput = input.some((entry: { type?: string }) => entry.type === 'function_call_output');
      const frames = [...responses[hasToolOutput ? 1 : 0]!, { type: 'response.completed', response: {} }];
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const received: Record<string, string>[] = [];
  const reply = createTool({
    id: 'reply',
    description: 'Record a reply',
    inputSchema: z.object({ label: z.string(), [key]: z.string() }),
    execute: async input => {
      received.push(input);
      return 'sent';
    },
  });
  const memory = new MockMemory();
  const agent = new Agent({
    id: 'citation-replay',
    name: 'Citation replay',
    instructions: 'Reply using the source.',
    model: openai.responses('gpt-5.4-mini'),
    tools: { reply },
    memory,
  });
  const thread = { thread: 'citation-thread', resource: 'citation-user' };
  const result = await agent.stream('Tell me about Paris.', { memory: thread });
  const text: string[] = [];
  const args: string[] = [];
  for await (const chunk of result.fullStream) {
    if (chunk.type === 'text-delta') text.push(chunk.payload.text);
    if (chunk.type === 'tool-call-delta') args.push(chunk.payload.argsTextDelta);
  }
  expect(text.join('')).toBe('Paris.');
  expect(await result.text).toBe('Paris.');
  expect(JSON.parse(args.join(''))).toEqual(expected);
  expect(received).toEqual([expected]);
  expect(await result.sources).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ url }) }));
  const { messages } = await memory.recall({ threadId: thread.thread, resourceId: thread.resource });
  expect(JSON.stringify(messages)).toContain('Paris.');
  expect(JSON.stringify(messages)).not.toContain(`first${marker}`);
  expect(JSON.stringify(messages)).not.toContain(`Paris${marker}`);
});

it('does not treat identical literal text as a marker for a different provider', async () => {
  const agent = new Agent({
    id: 'literal-citations',
    name: 'Literal citations',
    instructions: 'Echo text.',
    model: new MockLanguageModelV2({
      provider: 'anthropic.messages',
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'text' },
          { type: 'text-delta', id: 'text', delta: marker },
          { type: 'text-end', id: 'text' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    }),
  });
  const result = await agent.stream('Echo the literal marker.');
  await result.consumeStream();
  expect(await result.text).toBe(marker);
});
