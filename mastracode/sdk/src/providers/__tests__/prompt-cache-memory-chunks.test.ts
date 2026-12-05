import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MessageList } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import { ObservationalMemory } from '@mastra/memory/processors';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MastraCodeGateway } from '../../agents/mastracode-gateway.js';
import type { CredentialStore } from '../../auth/types.js';
import { ANTHROPIC_PROMPT_CACHE_TTL } from '../anthropic-prompt-cache.js';

// Observational memory renders each observation chunk as its own closed `<observations>` block and adds new
// chunks after the older ones, then date hints, the current task and the suggested response. The main agent's
// cache processor marks the last chunk, so the next request reads back every chunk a memory update left unchanged.
// Where each mark goes is specified in core's anthropic-cache.test.ts; this file checks what reaches Anthropic.

// What reaches Anthropic when observational memory really renders the context, sent over HTTP to a local server.
describe('cache_control the main agent sends for observational memory chunks', () => {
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

  type Caller = {
    tools?: any[];
    markInstructions?: boolean;
    automatic?: boolean;
    hint?: boolean;
  };
  let lastWarnings: any[] = [];

  async function send(activeObservations: string, currentDate: string, currentTask: string, caller: Caller = {}) {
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
    const prompt: any[] = list.get.all.aiV5.prompt();
    if (caller.markInstructions) prompt[0] = { ...prompt[0], providerOptions: callerMark };
    if (caller.hint) {
      const last = prompt
        .map(m => typeof m.content === 'string' && m.content.startsWith('<observations>\n'))
        .lastIndexOf(true);
      prompt[last] = { ...prompt[last], providerOptions: { mastra: { cacheBoundary: true } } };
    }
    // The main agent's input step, then its model request, as the agent runs them.
    const processor = new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL });
    const state: Record<string, unknown> = {};
    processor.processInputStep({
      tools: Object.fromEntries((caller.tools ?? []).map(tool => [tool.name, tool])),
      providerOptions: caller.automatic ? callerMark : undefined,
      state,
    } as any);
    const marked = processor.processLLMRequest({
      prompt,
      model,
      apiProviderId: model.provider,
      messageList: list,
      state,
    } as any);
    const before = bodies.length;
    const result = await (model as any).doGenerate({
      prompt: marked?.prompt ?? prompt,
      tools: caller.tools,
      ...(caller.automatic ? { providerOptions: callerMark } : {}),
    });
    lastWarnings = result.warnings ?? [];
    expect(bodies.length).toBe(before + 1);
    expect(bodies.at(-1).url).toBe('/v1/messages');
    return bodies.at(-1).body;
  }

  const callerMark = { anthropic: { cacheControl: { type: 'ephemeral' } } };
  const lookupTool = {
    type: 'function',
    name: 'lookup',
    description: 'Look something up',
    inputSchema: { type: 'object', properties: {} },
    providerOptions: callerMark,
  };
  const capWarnings = () => lastWarnings.filter(w => JSON.stringify(w).includes('breakpoint'));
  const lastMessageMarked = (body: any) => {
    const content = body.messages.at(-1).content;
    return Array.isArray(content) && content.some((part: any) => part.cache_control);
  };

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

  // Anthropic takes at most 4 marks and the adapter drops the rest, so the chunk mark is the one to give up.
  it('skips the chunk mark when a caller tool mark would make five, so the tool keeps its mark', async () => {
    const body = await send(twoChunks, '2026-11-21T12:00:00Z', 'Pack the boxes', { tools: [lookupTool] });

    expect(body.tools[0].cache_control).toBeDefined();
    expect(lastMessageMarked(body)).toBe(true);
    expect(body.system[lastChunkIndex(body)].cache_control).toBeUndefined();
    expect(breakpoints(body)).toBe(4);
    expect(capWarnings()).toEqual([]);
  });

  it('skips the chunk mark when a caller system mark would make five, so the last message keeps its mark', async () => {
    const body = await send(twoChunks, '2026-11-21T12:00:00Z', 'Pack the boxes', { markInstructions: true });

    // The Claude Code identity block comes first on the OAuth route.
    expect(body.system.find((block: any) => block.text === 'Instructions').cache_control).toBeDefined();
    expect(lastMessageMarked(body)).toBe(true);
    expect(body.system[lastChunkIndex(body)].cache_control).toBeUndefined();
    expect(breakpoints(body)).toBe(4);
    expect(capWarnings()).toEqual([]);
  });

  // Request-level `cacheControl` turns on Anthropic's automatic caching, which takes one of the four slots;
  // a request with no slot left for it is rejected.
  it('leaves the latest message to automatic caching and gives its slot to the last chunk', async () => {
    const body = await send(twoChunks, '2026-11-21T12:00:00Z', 'Pack the boxes', { automatic: true });

    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(breakpoints(body)).toBe(4);
    expect(lastMessageMarked(body)).toBe(false);
    expect(markedSystem(body)).toContain(lastChunkIndex(body));
    expect(capWarnings()).toEqual([]);
  });

  it('marks the hinted chunk and never sends the hint to Anthropic', async () => {
    const body = await send(twoChunks, '2026-11-21T12:00:00Z', 'Pack the boxes', { hint: true });

    expect(markedSystem(body)).toContain(lastChunkIndex(body));
    expect(breakpoints(body)).toBe(4);
    const wire = JSON.stringify(body);
    expect(wire.includes('cacheBoundary')).toBe(false);
    expect(wire.includes('"mastra"')).toBe(false);
  });
});
