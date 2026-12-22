import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { noopLogger } from '../../logger';
import { Agent } from '../index';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

// MockLanguageModelV2: the assertion is on the agent logger, which aimock scenarios cannot observe.
it.each([
  ['after', false],
  ['before', true],
])(
  'does not warn about a missing tool call when a provider-executed result arrives %s its call in the same stream',
  async (_order, resultFirst) => {
    const call = {
      type: 'tool-call' as const,
      toolCallId: 'ws-1',
      toolName: 'web_search',
      input: '{"query":"mastra"}',
      providerExecuted: true,
    };
    const result = {
      type: 'tool-result' as const,
      toolCallId: 'ws-1',
      toolName: 'web_search',
      result: { sources: ['https://mastra.ai'] },
      providerExecuted: true,
    };

    const agent = new Agent({
      id: 'provider-executed-warning-agent',
      name: 'Provider Executed Warning Agent',
      instructions: 'You are a helpful assistant.',
      model: new MockLanguageModelV2({
        doStream: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            ...(resultFirst ? [result, call] : [call, result]),
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: 'Found it.' },
            { type: 'text-end', id: 't1' },
            { type: 'finish', finishReason: 'stop', usage },
          ]),
        }),
      }),
      tools: {
        web_search: {
          type: 'provider-defined',
          id: 'openai.web_search',
          name: 'web_search',
          inputSchema: z.object({ query: z.string() }),
          args: {},
        } as any,
      },
    });

    const logger = { ...noopLogger, warn: vi.fn() };
    agent.__setLogger(logger);

    const stream = await agent.stream('search the web');
    await stream.consumeStream();

    const toolParts = (await stream.response).messages
      .flatMap(m => (Array.isArray(m.content) ? m.content : []))
      .filter(p => p.type === 'tool-call' || p.type === 'tool-result');
    expect(toolParts.map(p => p.type)).toEqual(['tool-call', 'tool-result']);

    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no matching tool call found'));
  },
);
