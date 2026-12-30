import { createOpenAI } from '@ai-sdk/openai-v6';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent } from '../agent';
import { createTool } from '../tools';

describe('history tool-call key order on the wire (#33168)', () => {
  it('sends historical OpenAI Responses arguments in the order the model wrote them', async () => {
    const bodies: any[] = [];
    const openai = createOpenAI({
      apiKey: 'test',
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init!.body)));
        return new Response(
          JSON.stringify({
            id: 'resp_1',
            created_at: 0,
            model: 'gpt-5',
            output: [
              {
                type: 'message',
                id: 'msg_1',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'done', annotations: [] }],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    });
    const search = createTool({
      id: 'search',
      description: 'search',
      inputSchema: z.object({ query: z.string(), limit: z.number(), extra: z.number().optional() }),
      execute: async () => 'ok',
    });
    const agent = new Agent({
      id: 'a',
      name: 'a',
      instructions: 'x',
      model: openai.responses('gpt-5'),
      tools: { search },
    });

    await agent.generate([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'search', input: { limit: 5, query: 'x', extra: 1 } },
        ],
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'search', output: { type: 'text', value: 'ok' } }],
      },
    ] as any);

    const call = bodies[0].input.find((item: any) => item.type === 'function_call');
    expect(Object.keys(JSON.parse(call.arguments))).toEqual(['limit', 'query', 'extra']);
  });
});
