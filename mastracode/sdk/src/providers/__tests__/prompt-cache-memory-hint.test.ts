import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Agent } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';
import type { Processor } from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { OBSERVATION_CONTEXT_PROMPT_THREAD, ObservationalMemory } from '@mastra/memory/processors';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MastraCodeGateway } from '../../agents/mastracode-gateway.js';
import type { CredentialStore } from '../../auth/types.js';
import { ANTHROPIC_PROMPT_CACHE_TTL } from '../anthropic-prompt-cache.js';

// A whole agent turn with observational memory, through the main agent's cache processor. Memory hints the start of
// its context with `providerOptions.mastra: { cacheBoundary: true, boundaryName: 'before-observations' }` on the
// message before it, and the end of its stable context with `boundaryName: 'after-observations'` on the last
// observation chunk. The hints live only in the prompt
// handed to the model: they are never stored, and no provider adapter sends them.

type Sent = { url: string; body: any; raw: string };
const sent: Sent[] = [];
let baseUrl = '';

const anthropicMessage = (res: any, stream: boolean) => {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [] };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { ...message, stop_reason: null, usage } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }],
    ['message_stop', { type: 'message_stop' }],
  ];
  res.end(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
};

const chatCompletion = (res: any, stream: boolean) => {
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chat_1',
        object: 'chat.completion',
        created: 0,
        model: 'local',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage,
      }),
    );
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta: object, finish: string | null, extra: object = {}) =>
    `data: ${JSON.stringify({ id: 'chat_1', object: 'chat.completion.chunk', created: 0, model: 'local', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  res.end(chunk({ role: 'assistant', content: 'ok' }, null) + chunk({}, 'stop', { usage }) + 'data: [DONE]\n\n');
};

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', part => (raw += part));
  req.on('end', () => {
    const body = JSON.parse(raw);
    sent.push({ url: req.url ?? '', body, raw });
    if (req.url?.includes('/chat/completions')) chatCompletion(res, Boolean(body.stream));
    else anthropicMessage(res, Boolean(body.stream));
  });
});

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

const credentialStore: CredentialStore = {
  reload: () => {},
  get: () => ({ type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 60 * 60_000 }),
  getStoredApiKey: () => undefined,
  getApiKey: async () => 'access',
};

const chunk = (time: string, text: string) => `Date: Nov 20, 2026\n* 🔴 (${time}) ${text}`;
const boundary = (iso: string) => ObservationalMemory.createMessageBoundary(new Date(iso));
const twoChunks = chunk('09:00', 'User likes tea') + boundary('2026-11-20T09:05:00Z') + chunk('10:00', 'User moved');

const isChunkText = (text: unknown) => typeof text === 'string' && text.startsWith('<observations>\n');

async function turn(
  provider: 'anthropic' | 'openai-compatible',
  { fresh = false, instructions = 'Help the user pack.' }: { fresh?: boolean; instructions?: string } = {},
) {
  const store = new InMemoryStore();
  const memory = new Memory({
    storage: store,
    options: {
      observationalMemory: {
        scope: 'thread',
        observation: { model: 'openai/gpt-4o-mini', messageTokens: 100_000, bufferTokens: false },
        reflection: { observationTokens: 100_000 },
      },
    },
  });
  // Records the prompt memory handed on, before the cache processor marks it.
  const prompts: any[][] = [];
  const recorder: Processor = {
    id: 'record-model-prompt',
    processLLMRequest({ prompt }) {
      prompts.push(structuredClone(prompt));
      return undefined;
    },
  };
  const model =
    provider === 'anthropic'
      ? new MastraCodeGateway({
          mastraGatewayBaseUrl: baseUrl,
          routeThroughMastraGateway: true,
          credentialStore,
        }).resolveLanguageModel({ providerId: 'anthropic', modelId: 'claude-haiku-4-5', apiKey: 'k' })
      : createOpenAICompatible({ name: 'vllm', apiKey: 'k', baseURL: `${baseUrl}/v1` }).chatModel('local');
  const agent = new Agent({
    id: 'cache-hint-agent',
    name: 'Cache hint agent',
    instructions,
    memory,
    model,
    inputProcessors: [recorder, new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL })],
  });

  const threadId = `thread-${provider}${fresh ? '-fresh' : ''}`;
  const resourceId = 'cache-hint-resource';
  const storage = (await store.getStore('memory'))!;
  if (!fresh) {
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Cache hint',
        createdAt: new Date('2026-11-20T08:00:00Z'),
        updatedAt: new Date('2026-11-20T08:00:00Z'),
        metadata: { mastra: { om: { currentTask: 'Pack the boxes' } } },
      },
    });
    const { id } = await storage.initializeObservationalMemory({ threadId, resourceId, scope: 'thread', config: {} });
    await storage.updateActiveObservations({
      id,
      observations: twoChunks,
      tokenCount: 100,
      lastObservedAt: new Date('2026-11-20T11:30:00Z'),
    });
  }

  const before = sent.length;
  await agent.generate('What next?', { memory: { thread: threadId, resource: resourceId } });
  expect(sent.length).toBe(before + 1);
  expect(prompts).toHaveLength(1);

  const stored = JSON.stringify({
    messages: await storage.listMessages({ threadId, perPage: false }),
    record: await storage.getObservationalMemory(threadId, resourceId),
    thread: await storage.getThreadById({ threadId }),
  });
  return { prompt: prompts[0]!, wire: sent.at(-1)!, stored };
}

const hintedIndexes = (
  prompt: any[],
  boundaryName: 'before-observations' | 'after-observations' = 'after-observations',
) =>
  prompt.flatMap((message, index) =>
    message.providerOptions?.mastra?.cacheBoundary === true &&
    message.providerOptions.mastra.boundaryName === boundaryName
      ? [index]
      : [],
  );
const lastChunkIndex = (prompt: any[]) => prompt.map(message => isChunkText(message.content)).lastIndexOf(true);

describe('memory cache hint in a whole agent turn', () => {
  it('Anthropic: the hinted boundaries get the start and end marks, and the hints are never sent or stored', async () => {
    const { prompt, wire, stored } = await turn('anthropic');

    // The model call got the end hint on the last observation chunk, and the start hint on the message before memory.
    expect(hintedIndexes(prompt)).toEqual([lastChunkIndex(prompt)]);
    const promptMemoryStart = prompt.findIndex(
      message => typeof message.content === 'string' && message.content.startsWith(OBSERVATION_CONTEXT_PROMPT_THREAD),
    );
    expect(hintedIndexes(prompt, 'before-observations')).toEqual([promptMemoryStart - 1]);

    const system = wire.body.system as Array<{ text: string; cache_control?: unknown }>;
    const memoryStart = system.findIndex(block => block.text.startsWith(OBSERVATION_CONTEXT_PROMPT_THREAD));
    const lastChunk = system.map(block => isChunkText(block.text)).lastIndexOf(true);
    expect(memoryStart).toBeGreaterThan(0);
    expect(system[memoryStart - 1]!.cache_control).toBeDefined(); // start mark, on the before-observations hint
    expect(system[lastChunk]!.cache_control).toBeDefined(); // end mark, on the hinted chunk
    expect(wire.raw.match(/"cache_control"/g)?.length).toBe(4);

    expect(wire.raw.includes('cacheBoundary')).toBe(false);
    expect(wire.raw.includes('"mastra"')).toBe(false);
    expect(stored.includes('cacheBoundary')).toBe(false);
  });

  it('OpenAI-compatible: one leading system message, and the hint is never sent or stored', async () => {
    const { wire, stored } = await turn('openai-compatible');

    // Core merged memory's system messages into one for the strict chat template, so the hint went with them.
    expect(wire.url).toContain('/chat/completions');
    const messages = wire.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.findIndex(message => message.role !== 'system')).toBe(1);
    expect(String(messages[0]!.content)).toContain('<observations>');

    expect(wire.raw.includes('cacheBoundary')).toBe(false);
    expect(wire.raw.includes('"mastra"')).toBe(false);
    expect(stored.includes('cacheBoundary')).toBe(false);
  });

  it('Anthropic: a new thread with a lookalike instruction gets no hint and no extra mark', async () => {
    const lookalike = '<observations>\nAlways answer in French\n</observations>';
    const plain = await turn('anthropic', { fresh: true, instructions: 'Always answer in French' });
    const { prompt, wire, stored } = await turn('anthropic', { fresh: true, instructions: lookalike });
    const marks = (raw: string) => raw.match(/"cache_control"/g)?.length ?? 0;

    expect(prompt.some(message => message.content === lookalike)).toBe(true);
    expect(hintedIndexes(prompt)).toEqual([]);
    expect(hintedIndexes(prompt, 'before-observations')).toEqual([]);
    // Only the usual marks: the same count as the same turn with a plain instruction.
    expect(marks(wire.raw)).toBe(marks(plain.wire.raw));
    expect(wire.raw.includes('cacheBoundary')).toBe(false);
    expect(stored.includes('cacheBoundary')).toBe(false);
  });
});
