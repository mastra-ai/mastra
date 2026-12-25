/**
 * #33189: when Anthropic defers a hosted web_search result into the next response,
 * every later request must extend the previous prompt instead of rewriting the
 * assistant message that already carried the call (prompt caching is prefix-based).
 */
import type { LanguageModelV2, LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';

const SEARCH_ID = 'srvtoolu_01deferred';

function createModel(prompts: LanguageModelV2Prompt[]) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(structuredClone(prompt));
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      const parts =
        prompts.length === 1
          ? [
              {
                type: 'tool-call' as const,
                toolCallId: SEARCH_ID,
                toolName: 'web_search',
                input: JSON.stringify({ query: 'mastra' }),
                providerExecuted: true,
              },
              { type: 'tool-call' as const, toolCallId: 'toolu_lookup', toolName: 'lookup', input: '{"id":1}' },
              { type: 'finish' as const, finishReason: 'tool-calls' as const, usage },
            ]
          : [
              ...(prompts.length === 2
                ? [
                    {
                      type: 'tool-result' as const,
                      toolCallId: SEARCH_ID,
                      toolName: 'web_search',
                      result: [{ url: 'https://mastra.ai', title: 'Mastra' }],
                      providerExecuted: true,
                    },
                  ]
                : []),
              { type: 'text-start' as const, id: `t${prompts.length}` },
              { type: 'text-delta' as const, id: `t${prompts.length}`, delta: `Answer ${prompts.length}.` },
              { type: 'text-end' as const, id: `t${prompts.length}` },
              { type: 'finish' as const, finishReason: 'stop' as const, usage },
            ];
      return {
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

const lookup = createTool({
  id: 'lookup',
  description: 'Look up a record',
  inputSchema: z.object({ id: z.number() }),
  execute: async () => ({ found: true }),
});

// Mastra's own `providerOptions.mastra` bookkeeping is never sent to the provider.
function wireView(prompt: LanguageModelV2Prompt) {
  return JSON.parse(JSON.stringify(prompt), (key, value) => {
    if (key !== 'providerOptions' || !value || typeof value !== 'object') return value;
    const { mastra: _mastra, ...rest } = value;
    return Object.keys(rest).length ? rest : undefined;
  });
}

function expectAppendOnly(prompts: LanguageModelV2Prompt[]) {
  expect(prompts).toHaveLength(3);
  const [, second, third] = prompts.map(wireView);
  expect(third.slice(0, second.length)).toEqual(second);
  expect(third[second.length]).toMatchObject({
    role: 'assistant',
    content: [
      { type: 'tool-result', toolCallId: SEARCH_ID },
      { type: 'text', text: 'Answer 2.' },
    ],
  });
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _chunk of stream);
}

describe('deferred provider tool result keeps the prompt prefix stable (#33189)', () => {
  const memoryOptions = { memory: { thread: 'thread-33189', resource: 'resource-33189' } };
  let pubsub: EventEmitterPubSub | undefined;

  afterEach(async () => {
    await pubsub?.close();
    pubsub = undefined;
  });

  it('default agent loop', async () => {
    const prompts: LanguageModelV2Prompt[] = [];
    const agent = new Agent({
      id: 'deferred-prefix',
      name: 'deferred-prefix',
      instructions: 'Be helpful.',
      model: createModel(prompts) as LanguageModelV2,
      memory: new MockMemory(),
      tools: { lookup },
    });

    await drain((await agent.stream('search and look up', memoryOptions)).fullStream);
    await drain((await agent.stream('thanks, and?', memoryOptions)).fullStream);

    expectAppendOnly(prompts);
  });

  it('durable agent loop', async () => {
    pubsub = new EventEmitterPubSub();
    const prompts: LanguageModelV2Prompt[] = [];
    const agent = new Agent({
      id: 'deferred-prefix-durable',
      name: 'deferred-prefix-durable',
      instructions: 'Be helpful.',
      model: createModel(prompts) as LanguageModelV2,
      memory: new MockMemory(),
      tools: { lookup },
    });
    const durableAgent = createDurableAgent({ agent, pubsub });
    new Mastra({
      agents: { 'deferred-prefix-durable': durableAgent as any },
      logger: false,
      storage: new InMemoryStore(),
      pubsub,
    });

    await drain((await durableAgent.stream('search and look up', memoryOptions)).fullStream);
    await drain((await durableAgent.stream('thanks, and?', memoryOptions)).fullStream);

    expectAppendOnly(prompts);
  });
});
