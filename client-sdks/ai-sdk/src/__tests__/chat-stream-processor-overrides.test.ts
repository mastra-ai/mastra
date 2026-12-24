import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import type { InputProcessor } from '@mastra/core/processors';
import { expect, it, vi } from 'vitest';

import { handleChatStream } from '../chat-route';

const guard: InputProcessor = {
  id: 'guard',
  processInput: ({ abort }) => abort('blocked by guard'),
};

// Next.js, Nuxt, SvelteKit and Astro handlers pass the parsed request body straight in as `params`.
// https://github.com/mastra-ai/mastra/issues/33789
it.each([
  { where: 'the agent', agentProcessors: [guard], defaultOptions: undefined },
  { where: 'defaultOptions', agentProcessors: undefined, defaultOptions: { inputProcessors: [guard] } },
])('handleChatStream keeps a guardrail set on $where when the body sends empty processors', async setup => {
  const doStream = vi.fn(async () => ({
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'text-1' },
      { type: 'text-delta', id: 'text-1', delta: 'unguarded' },
      { type: 'text-end', id: 'text-1' },
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ] as any),
  }));
  const agent = new Agent({
    id: 'guarded',
    name: 'Guarded',
    instructions: 'Help.',
    model: new MockLanguageModelV2({ doStream }),
    inputProcessors: setup.agentProcessors,
  });
  const params = JSON.parse(
    JSON.stringify({
      messages: [{ id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      inputProcessors: [],
      outputProcessors: [],
      errorProcessors: [],
    }),
  );

  const stream = await handleChatStream({
    mastra: new Mastra({ agents: { guarded: agent }, logger: false }),
    agentId: 'guarded',
    params,
    defaultOptions: setup.defaultOptions,
  });
  const chunks: unknown[] = [];
  for await (const chunk of stream as any) chunks.push(chunk);

  expect(doStream).not.toHaveBeenCalled();
  expect(JSON.stringify(chunks)).toContain('blocked by guard');
});
