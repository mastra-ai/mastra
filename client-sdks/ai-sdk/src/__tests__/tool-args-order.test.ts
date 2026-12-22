import { readUIMessageStream as readV5 } from '@internal/ai-sdk-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { readUIMessageStream as readV6 } from '@internal/ai-v6';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { handleChatStream } from '../chat-route';

// Not alphabetical and not the tool's schema order.
const ARGUMENTS = '{"zip":"75001","options":{"units":"c","days":[{"to":2,"from":1}]},"city":"Paris"}';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

describe('tool argument key order in a chat without memory', () => {
  it.each(['v5', 'v6'] as const)('sends the same call again from %s UI messages', async version => {
    const replayed: string[][] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        replayed.push(
          prompt.flatMap(message =>
            message.role === 'assistant'
              ? message.content.flatMap(part => (part.type === 'tool-call' ? [JSON.stringify(part.input)] : []))
              : [],
          ),
        );
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            ...(replayed.length === 1
              ? [
                  { type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input: ARGUMENTS },
                  { type: 'finish', finishReason: 'tool-calls', usage },
                ]
              : [
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: 'Sunny.' },
                  { type: 'text-end', id: 't' },
                  { type: 'finish', finishReason: 'stop', usage },
                ]),
          ] as any),
        };
      },
    });
    const agent = new Agent({
      id: 'weather-agent',
      name: 'Weather Agent',
      instructions: 'test',
      model,
      tools: {
        weather: createTool({
          id: 'weather',
          description: 'Get the weather.',
          inputSchema: z.object({
            city: z.string(),
            options: z.object({ days: z.array(z.object({ from: z.number(), to: z.number() })), units: z.string() }),
            zip: z.string(),
          }),
          execute: async () => ({ sky: 'clear' }),
        }),
      },
    });
    const mastra = new Mastra({ agents: { weatherAgent: agent }, logger: false });
    const send = async (messages: any[]) => {
      const stream = await handleChatStream({ mastra, agentId: 'weatherAgent', params: { messages }, version } as any);
      let answer: unknown;
      const read = (version === 'v6' ? readV6 : readV5) as any;
      for await (const message of read({ stream })) answer = message;
      return JSON.parse(JSON.stringify(answer));
    };
    const user = (id: string, text: string) => ({ id, role: 'user', parts: [{ type: 'text', text }] });

    const question = user('user-1', 'Weather in Paris?');
    const answer = await send([question]);
    await send([question, answer, user('user-2', 'Thanks')]);

    expect(replayed).toEqual([[], [ARGUMENTS], [ARGUMENTS]]);
  });
});
