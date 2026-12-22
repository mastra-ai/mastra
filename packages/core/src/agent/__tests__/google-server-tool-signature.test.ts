import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createTool } from '../../tools';
import { Agent } from '../agent';

const CALL_ID = 'call_search_1';
const serverTool = { serverToolCallId: CALL_ID, serverToolType: 'GOOGLE_SEARCH_WEB' };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

describe('Google server tool alongside a local tool (#34082)', () => {
  it("sends the server tool call's thought signature back on the next step", async () => {
    const prompts: any[] = [];
    const steps = [
      [
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolCallId: CALL_ID,
          toolName: 'server:GOOGLE_SEARCH_WEB',
          input: '{"queries":["test query"]}',
          providerExecuted: true,
          dynamic: true,
          providerMetadata: { google: { ...serverTool, thoughtSignature: 'SIG_CALL' } },
        },
        // The Google provider sends neither providerExecuted nor the call's signature here.
        {
          type: 'tool-result',
          toolCallId: CALL_ID,
          toolName: 'server:GOOGLE_SEARCH_WEB',
          result: { search_suggestions: 'ok' },
          providerMetadata: { google: serverTool },
        },
        { type: 'tool-call', toolCallId: 'call_local_2', toolName: 'lookup_docs', input: '{"q":"hello"}' },
        { type: 'finish', finishReason: 'tool-calls', usage },
      ],
      [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'done' },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: 'stop', usage },
      ],
    ];
    const model = {
      specificationVersion: 'v2' as const,
      provider: 'google.generative-ai',
      modelId: 'gemini-test',
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error('stream only');
      },
      doStream: async ({ prompt }: { prompt: unknown }) => {
        prompts.push(prompt);
        const chunks = steps[prompts.length - 1]!;
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
        };
      },
    };
    const agent = new Agent({
      id: 'google-server-tool',
      name: 'Google server tool',
      instructions: 'test',
      model: model as never,
      tools: {
        lookup_docs: createTool({
          id: 'lookup_docs',
          description: 'lookup',
          inputSchema: z.object({ q: z.string() }),
          execute: async () => ({ found: true }),
        }),
      },
    });

    const stream = await agent.stream('hi');
    await stream.consumeStream();

    expect(prompts).toHaveLength(2);
    const parts = prompts[1].flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
    const find = (type: string) => parts.find((p: any) => p.type === type && p.toolCallId === CALL_ID);
    expect(find('tool-call').providerOptions.google).toEqual({ ...serverTool, thoughtSignature: 'SIG_CALL' });
    expect(find('tool-result').providerOptions.google).toEqual(serverTool);
  });
});
