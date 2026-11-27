import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MessageList } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { OBSERVATION_CONTEXT_PROMPT_THREAD, ObservationalMemory } from '@mastra/memory/processors';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MastraCodeGateway } from '../../agents/mastracode-gateway.js';
import type { CredentialStore } from '../../auth/types.js';
import { createPromptCacheMiddleware } from '../claude-max.js';

// Observational memory renders each observation chunk as its own closed `<observations>` block and adds new
// chunks after the older ones, then date hints, the current task and the suggested response. A mark on the
// last chunk lets the next request read back every chunk that a memory update left unchanged.

const chunkedMemoryPrompt = (chunks: string[], tail: string[]) => [
  { role: 'system', content: 'Instructions' },
  { role: 'system', content: 'Skills' },
  { role: 'system', content: `${OBSERVATION_CONTEXT_PROMPT_THREAD}\n\nIMPORTANT: reference these observations.` },
  ...chunks.map(chunk => ({ role: 'system', content: `<observations>\n${chunk}\n</observations>` })),
  ...tail.map(content => ({ role: 'system', content })),
  { role: 'user', content: [{ type: 'text', text: 'Next question' }] },
];

const cachedIndexes = (prompt: any[]) =>
  prompt.flatMap((message, index) => {
    const parts = typeof message.content === 'string' ? [message] : message.content;
    return parts.some((part: any) => part.providerOptions?.anthropic?.cacheControl) ? [index] : [];
  });

const transform = async (scope: 'conversation' | 'system', prompt: any[]) =>
  (await createPromptCacheMiddleware(scope).transformParams!({ params: { prompt }, type: 'stream' } as any))
    .prompt as any[];

describe('createPromptCacheMiddleware with observation chunks', () => {
  const tail = ['<observation-date-hints>\nhint\n</observation-date-hints>', '<current-task>\nShip\n</current-task>'];

  it('marks the last observation chunk, the message before memory, the last system message and the last message', async () => {
    const out = await transform('conversation', chunkedMemoryPrompt(['chunk one', 'chunk two'], tail));

    // 0 Instructions, 1 Skills, 2 preamble, 3-4 chunks, 5 date hints, 6 current task, 7 user.
    expect(cachedIndexes(out)).toEqual([1, 4, 6, 7]);
  });

  it('marks the last chunk with the system scope too', async () => {
    const out = await transform('system', chunkedMemoryPrompt(['chunk one', 'chunk two'], tail));

    expect(cachedIndexes(out)).toEqual([1, 4, 6]);
  });

  it('adds no second mark when the last chunk is already the last system message', async () => {
    const out = await transform('conversation', chunkedMemoryPrompt(['chunk one', 'chunk two'], []));

    expect(cachedIndexes(out)).toEqual([1, 4, 5]);
  });

  it('leaves a system message that only looks like a chunk alone when no memory context precedes it', async () => {
    const prompt = chunkedMemoryPrompt(['chunk one'], tail).filter((_, index) => index !== 2);
    const out = await transform('conversation', prompt);

    // 0 Instructions, 1 Skills, 2 chunk-like, 3 date hints, 4 current task, 5 user.
    expect(cachedIndexes(out)).toEqual([4, 5]);
  });
});

// What reaches Anthropic when observational memory really renders the context, sent over HTTP to a local server.
describe('cache_control sent for observational memory chunks', () => {
  const bodies: any[] = [];
  let baseUrl = '';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      bodies.push({ url: req.url, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-4-5',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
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
  const twoChunks =
    chunk('09:00', 'User likes tea') + boundary('2026-11-20T09:05:00Z') + chunk('10:00', 'User moved to Sooke');
  const threeChunks = twoChunks + boundary('2026-11-20T10:05:00Z') + chunk('11:00', 'User adopted a cat');

  async function send(activeObservations: string, currentDate: string, currentTask: string) {
    const store = await new InMemoryStore().getStore('memory');
    if (!store) throw new Error('InMemoryStore has no memory domain');
    await store.saveThread({
      thread: {
        id: 'thread-1',
        resourceId: 'resource-1',
        title: 'thread',
        createdAt: new Date('2026-11-20T08:00:00Z'),
        updatedAt: new Date('2026-11-20T08:00:00Z'),
        metadata: { mastra: { om: { currentTask } } },
      },
    });
    const om = new ObservationalMemory({
      storage: store,
      scope: 'thread',
      observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000, bufferTokens: 200 },
      reflection: { model: 'openai/gpt-4o-mini', observationTokens: 2000 },
    });
    const context = await om.buildContextSystemMessages({
      threadId: 'thread-1',
      resourceId: 'resource-1',
      record: { activeObservations } as any,
      currentDate: new Date(currentDate),
    });
    const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
    list.addSystem('Instructions');
    list.addSystem('Skills');
    for (const message of context ?? []) list.addSystem(message, 'observational-memory');
    list.add({ role: 'user', content: 'Next question' }, 'input');

    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: baseUrl,
      routeThroughMastraGateway: true,
      credentialStore,
    });
    const model = gateway.resolveLanguageModel({ providerId: 'anthropic', modelId: 'claude-haiku-4-5', apiKey: 'k' });
    const before = bodies.length;
    await (model as any).doGenerate({ prompt: list.get.all.aiV5.prompt() });
    expect(bodies.length).toBe(before + 1);
    expect(bodies.at(-1).url).toBe('/v1/messages');
    return bodies.at(-1).body;
  }

  const isChunk = (block: any) => typeof block.text === 'string' && block.text.startsWith('<observations>\n');
  const lastChunkIndex = (body: any): number => body.system.map(isChunk).lastIndexOf(true);
  const markedSystem = (body: any) => body.system.flatMap((block: any, i: number) => (block.cache_control ? [i] : []));
  const withoutMarks = (blocks: any[]) => JSON.stringify(blocks.map(({ cache_control: _, ...block }) => block));
  const breakpoints = (body: any) => JSON.stringify(body).match(/"cache_control"/g)?.length ?? 0;

  it('marks the last chunk, and a new chunk keeps the system up to the old mark byte-identical', async () => {
    const before = await send(twoChunks, '2026-11-21T12:00:00Z', 'Pack the boxes');
    const after = await send(threeChunks, '2026-11-21T12:00:00Z', 'Pack the boxes');
    const oldMark = lastChunkIndex(before);

    expect(before.system.filter(isChunk)).toHaveLength(2);
    expect(after.system.filter(isChunk)).toHaveLength(3);
    expect(markedSystem(before)).toContain(oldMark);
    expect(markedSystem(after)).toContain(lastChunkIndex(after));
    expect(lastChunkIndex(after)).toBe(oldMark + 1);
    expect(withoutMarks(after.system.slice(0, oldMark + 1))).toBe(withoutMarks(before.system.slice(0, oldMark + 1)));
    expect(breakpoints(before)).toBe(4);
    expect(breakpoints(after)).toBe(4);
  });

  it('keeps the mark and everything up to it when the date hints and the current task change', async () => {
    const before = await send(twoChunks, '2026-11-21T12:00:00Z', 'Pack the boxes');
    const after = await send(twoChunks, '2026-11-23T12:00:00Z', 'Book the movers');
    const mark = lastChunkIndex(before);

    expect(JSON.stringify(after.system)).not.toBe(JSON.stringify(before.system));
    expect(JSON.stringify(after.system.slice(mark + 1))).toContain('Book the movers');
    expect(JSON.stringify(after.system.slice(mark + 1))).toContain('observation-date-hints');
    expect(lastChunkIndex(after)).toBe(mark);
    expect(JSON.stringify(after.system.slice(0, mark + 1))).toBe(JSON.stringify(before.system.slice(0, mark + 1)));
    expect(before.system[mark].cache_control).toBeDefined();
    expect(breakpoints(after)).toBe(4);
  });
});
