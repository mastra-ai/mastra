import { MessageList } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import { ObservationalMemory } from '@mastra/memory/processors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraCodeGateway } from '../../agents/mastracode-gateway.js';
import type { AuthCredential, CredentialStore } from '../../auth/types.js';
import { ANTHROPIC_PROMPT_CACHE_TTL, createAnthropicCacheProcessor } from '../anthropic-prompt-cache.js';
import { createPromptCacheMiddleware, opencodeClaudeMaxProvider } from '../claude-max.js';

function fakeStore(data: Record<string, AuthCredential>): CredentialStore {
  return {
    reload: () => {},
    get: provider => data[provider],
    getStoredApiKey: provider => {
      const cred = data[provider];
      return cred?.type === 'api_key' ? cred.key : undefined;
    },
    getApiKey: async provider => {
      const cred = data[provider];
      if (!cred) return undefined;
      return cred.type === 'api_key' ? cred.key : cred.access;
    },
  };
}

const oneHourCache = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } };
const fiveMinuteCache = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } };

const conversationPrompt = () => [
  { role: 'system', content: 'Instructions' },
  { role: 'system', content: 'Memory' },
  { role: 'user', content: [{ type: 'text', text: 'First question' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Earlier part' },
      { type: 'text', text: 'Follow-up' },
    ],
  },
];

describe('createPromptCacheMiddleware', () => {
  it('conversation scope writes 1h breakpoints on the last system message and the last prompt message only', async () => {
    const result = await createPromptCacheMiddleware('conversation').transformParams!({
      params: { prompt: conversationPrompt() },
      type: 'stream',
    } as any);
    const out = result.prompt as any[];

    expect(out[0].providerOptions).toBeUndefined();
    expect(out[1].providerOptions).toEqual(oneHourCache);
    expect(out[2].content[0].providerOptions).toBeUndefined();
    expect(out[3].content[0].providerOptions).toBeUndefined();
    expect(out[4].content[0].providerOptions).toBeUndefined();
    expect(out[4].content[1].providerOptions).toEqual(oneHourCache);
  });

  it('system scope writes one 5m breakpoint on the last system message and leaves the messages uncached', async () => {
    const result = await createPromptCacheMiddleware('system').transformParams!({
      params: { prompt: conversationPrompt() },
      type: 'generate',
    } as any);
    const out = result.prompt as any[];

    expect(out[0].providerOptions).toBeUndefined();
    expect(out[1].providerOptions).toEqual(fiveMinuteCache);
    for (const message of out.slice(2)) {
      for (const part of message.content) expect(part.providerOptions).toBeUndefined();
    }
  });
});

const cachedIndexes = (prompt: any[]) =>
  prompt.flatMap((message, index) => {
    const parts = typeof message.content === 'string' ? [message] : message.content;
    return parts.some((part: any) => part.providerOptions?.anthropic?.cacheControl) ? [index] : [];
  });

// The main agent's AnthropicCacheProcessor marks the prompt before the model's middleware sees it. Which routes
// get it is decided where the agent's input processors are built (see __tests__/index.test.ts).
describe('main agent AnthropicCacheProcessor', () => {
  it('marks native Anthropic Messages routes with 1h marks', () => {
    const out = new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL }).processLLMRequest({
      prompt: conversationPrompt(),
      model: { provider: 'anthropic.messages', modelId: 'claude-sonnet-5-5' },
      apiProviderId: 'anthropic.messages',
      state: {},
    } as any)?.prompt as any[];

    expect(cachedIndexes(out)).toEqual([1, 4]);
    expect(out[1].providerOptions).toEqual(oneHourCache);
  });

  // Fallback hops reuse the request's processor, so a gateway hop must not take the marks from a native one.
  it('marks each native call and skips each call the route check names, on one instance', async () => {
    const processor = createAnthropicCacheProcessor(
      async ({ model }) => model.id === 'mastra/anthropic/claude-sonnet-5-5',
    )!;
    const call = async (id: string) => {
      const args = {
        prompt: conversationPrompt(),
        model: { id, provider: 'anthropic.messages', modelId: 'claude-sonnet-5-5' },
        apiProviderId: 'anthropic.messages',
        messageList: new MessageList(),
        tools: {},
        state: {},
      } as any;
      // The loop runs every hook a processor defines, so a hook the wrapper forwards must exist on the core processor.
      await processor.processInputStep?.(args);
      const out = (await processor.processLLMRequest!(args))?.prompt as any[] | undefined;
      return out ? cachedIndexes(out) : [];
    };

    expect(await call('anthropic/claude-sonnet-5-5')).toEqual([1, 4]);
    expect(await call('mastra/anthropic/claude-sonnet-5-5')).toEqual([]);
    expect(await call('anthropic/claude-sonnet-5-5')).toEqual([1, 4]);
  });
});

describe('createPromptCacheMiddleware after the cache processor', () => {
  it('keeps the marks already on the prompt and adds none of its own', async () => {
    const prompt: any[] = conversationPrompt();
    prompt[0] = { ...prompt[0], providerOptions: fiveMinuteCache };
    prompt[1] = { ...prompt[1], providerOptions: fiveMinuteCache };
    prompt[4] = {
      ...prompt[4],
      content: [prompt[4].content[0], { ...prompt[4].content[1], providerOptions: fiveMinuteCache }],
    };

    const result = await createPromptCacheMiddleware('conversation').transformParams!({
      params: { prompt },
      type: 'stream',
    } as any);
    const out = result.prompt as any[];

    expect(cachedIndexes(out)).toEqual([0, 1, 4]);
    expect(out[1].providerOptions).toEqual(fiveMinuteCache);
    expect(out[4].content[1].providerOptions).toEqual(fiveMinuteCache);
  });

  // Anthropic allows four marks per request: prompt marks, tool marks and request-level caching together.
  const transform = async (params: Record<string, unknown>) =>
    (await createPromptCacheMiddleware('conversation').transformParams!({ params, type: 'stream' } as any))
      .prompt as any[];

  it('adds no mark when the prompt already holds four', async () => {
    const prompt: any[] = conversationPrompt();
    const markParts = (message: any, at: number) => ({
      ...message,
      content: message.content.map((part: any, i: number) =>
        i === at ? { ...part, providerOptions: fiveMinuteCache } : part,
      ),
    });
    prompt[0] = { ...prompt[0], providerOptions: fiveMinuteCache };
    prompt[2] = markParts(prompt[2], 0);
    prompt[3] = markParts(prompt[3], 0);
    prompt[4] = markParts(prompt[4], 0);

    const out = await transform({ prompt });
    expect(cachedIndexes(out)).toEqual([0, 2, 3, 4]);
    expect(out[4].content[1].providerOptions).toBeUndefined();
  });

  it('counts tool marks and request-level caching, marking the last system message before the latest', async () => {
    const prompt: any[] = conversationPrompt();
    prompt[0] = { ...prompt[0], providerOptions: fiveMinuteCache };
    const tools = [{ type: 'function', name: 'lookup', inputSchema: {}, providerOptions: fiveMinuteCache }];

    expect(cachedIndexes(await transform({ prompt, tools, providerOptions: fiveMinuteCache }))).toEqual([0, 1]);
    expect(cachedIndexes(await transform({ prompt, tools, providerOptions: { anthropic: {} } }))).toEqual([0, 1, 4]);
  });

  // Anthropic rejects a 1h mark that comes after a 5m one (tools, then system, then messages; no TTL means 5m).
  describe('TTL order', () => {
    const ttlAt = (message: any) => {
      const part = typeof message.content === 'string' ? message : message.content.at(-1);
      return (part.providerOptions ?? message.providerOptions)?.anthropic?.cacheControl?.ttl ?? '5m';
    };

    it('writes 5m after a caller 5m system mark', async () => {
      const prompt: any[] = conversationPrompt();
      prompt[0] = { ...prompt[0], providerOptions: fiveMinuteCache };

      const out = await transform({ prompt });
      expect(cachedIndexes(out)).toEqual([0, 1, 4]);
      expect([0, 1, 4].map(i => ttlAt(out[i]))).toEqual(['5m', '5m', '5m']);
    });

    it('writes 5m after a tool mark without a TTL', async () => {
      const tools = [
        {
          type: 'function',
          name: 'lookup',
          inputSchema: {},
          providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
        },
      ];

      const out = await transform({ prompt: conversationPrompt(), tools });
      expect(cachedIndexes(out)).toEqual([1, 4]);
      expect([1, 4].map(i => ttlAt(out[i]))).toEqual(['5m', '5m']);
    });

    it('keeps 1h marks before request-level 5m caching and leaves the last block to it', async () => {
      const out = await transform({ prompt: conversationPrompt(), providerOptions: fiveMinuteCache });
      // Request-level caching marks the last block itself; a 1h mark there is a TTL conflict Anthropic rejects.
      expect(cachedIndexes(out)).toEqual([1]);
      expect(ttlAt(out[1])).toBe('1h');
    });

    it('leaves out a 5m system mark before a caller 1h mark', async () => {
      const prompt: any[] = conversationPrompt();
      prompt[4] = {
        ...prompt[4],
        content: [prompt[4].content[0], { ...prompt[4].content[1], providerOptions: oneHourCache }],
      };

      const result = await createPromptCacheMiddleware('system').transformParams!({
        params: { prompt },
        type: 'generate',
      } as any);
      expect(cachedIndexes(result.prompt as any[])).toEqual([4]);
    });
  });
});

const routes = {
  'API-key route': {
    routeThroughMastraGateway: false,
    credential: { type: 'api_key', key: 'test' },
    url: 'https://api.anthropic.com/v1/messages',
  },
  'OAuth route through the Mastra gateway': {
    routeThroughMastraGateway: true,
    credential: { type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 60 * 60_000 },
    url: 'https://gateway.example.com/v1/messages',
  },
} satisfies Record<string, { routeThroughMastraGateway: boolean; credential: AuthCredential; url: string }>;

// What actually reaches the wire, per route and gateway scope.
describe.each(Object.entries(routes))('cache_control sent by the %s', (_name, route) => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function sentCacheControls(anthropicPromptCacheScope?: 'conversation' | 'system') {
    const bodies: any[] = [];
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init: RequestInit) => {
        urls.push(String(url));
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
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
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: 'https://gateway.example.com',
      routeThroughMastraGateway: route.routeThroughMastraGateway,
      anthropicPromptCacheScope,
      credentialStore: fakeStore({ anthropic: route.credential }),
    });
    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      apiKey: 'test',
    });

    await (model as any).doGenerate({
      prompt: [
        { role: 'system', content: 'Observer instructions' },
        { role: 'user', content: [{ type: 'text', text: 'Messages to observe' }] },
      ],
    });

    expect(urls).toEqual([route.url]);
    expect(bodies).toHaveLength(1);
    return JSON.stringify(bodies[0]).match(/"cache_control":\{[^}]*\}/g);
  }

  async function sentBodies(prompts: { prompt: any[]; messageList: MessageList }[]) {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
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
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: 'https://gateway.example.com',
      routeThroughMastraGateway: route.routeThroughMastraGateway,
      credentialStore: fakeStore({ anthropic: route.credential }),
    });
    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      apiKey: 'test',
    });
    // The main agent's processor marks each prompt, then the model's middleware sees it.
    const processor = new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL });
    for (const { prompt, messageList } of prompts) {
      const marked = processor.processLLMRequest({
        prompt,
        model,
        apiProviderId: model.provider,
        messageList,
        state: {},
      } as any);
      await (model as any).doGenerate({ prompt: marked?.prompt ?? prompt });
    }
    return bodies;
  }

  it('finds the context observational memory really renders', async () => {
    const store = await new InMemoryStore().getStore('memory');
    if (!store) throw new Error('InMemoryStore has no memory domain');
    const om = new ObservationalMemory({
      storage: store,
      scope: 'thread',
      observation: { model: 'openai/gpt-4o-mini', messageTokens: 1000, bufferTokens: 200 },
      reflection: { model: 'openai/gpt-4o-mini', observationTokens: 2000 },
    });
    const promptWith = async (activeObservations: string) => {
      const context = await om.buildContextSystemMessages({
        threadId: 'thread-1',
        resourceId: 'resource-1',
        record: { activeObservations } as any,
        currentDate: new Date('2026-11-21T12:00:00Z'),
      });
      const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
      list.addSystem('Instructions');
      list.addSystem('Skills');
      for (const message of context ?? []) list.addSystem(message, 'observational-memory');
      list.add({ role: 'user', content: 'Next question' }, 'input');
      return { prompt: list.get.all.aiV5.prompt(), messageList: list };
    };
    const [before, after] = await sentBodies([
      await promptWith('Date: Nov 21, 2026\n* 🔴 (09:00) User likes tea'),
      await promptWith('Date: Nov 21, 2026\n* 🔴 (09:00) User likes tea\n* 🔴 (09:30) User moved to Sooke'),
    ]);
    const firstMarked = (body: any) => body.system.findIndex((block: any) => block.cache_control);

    expect(JSON.stringify(before.system)).not.toBe(JSON.stringify(after.system));
    expect(before.system[firstMarked(before)].text).toBe('Skills');
    expect(after.system[firstMarked(after)].text).toBe('Skills');
    expect(JSON.stringify(after.system.slice(0, firstMarked(after) + 1))).toBe(
      JSON.stringify(before.system.slice(0, firstMarked(before) + 1)),
    );
    expect(JSON.stringify(after).match(/"cache_control"/g)).toHaveLength(4);
  });

  // Two caller marks and automatic caching leave the processor one slot. The model's middleware runs after it
  // and must not use a slot the processor left free on purpose: Anthropic rejects or drops a fifth mark.
  it('sends at most four marks when the processor and the middleware both run', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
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
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: 'https://gateway.example.com',
      routeThroughMastraGateway: route.routeThroughMastraGateway,
      credentialStore: fakeStore({ anthropic: route.credential }),
    });
    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      apiKey: 'test',
    });
    const callerMark = { anthropic: { cacheControl: { type: 'ephemeral' } } };
    const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
    list.addSystem('Instructions');
    list.addSystem('Skills');
    list.addSystem('Workspace');
    list.add({ role: 'user', content: 'Next question' }, 'input');
    const prompt: any[] = list.get.all.aiV5.prompt();
    prompt[0] = { ...prompt[0], providerOptions: callerMark };
    prompt[1] = { ...prompt[1], providerOptions: callerMark };

    const processor = new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL });
    const marked = processor.processLLMRequest({
      prompt,
      model,
      apiProviderId: model.provider,
      messageList: list,
      tools: {},
      providerOptions: callerMark,
      state: {},
    } as any);
    const result = await (model as any).doGenerate({ prompt: marked?.prompt ?? prompt, providerOptions: callerMark });
    const body = bodies[0];

    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    // The caller's marks carry no TTL (5m), so the processor's Workspace mark after them must be 5m too.
    expect(body.system.find((block: any) => block.text === 'Workspace').cache_control).toEqual({
      type: 'ephemeral',
      ttl: '5m',
    });
    expect(JSON.stringify(body).match(/"cache_control"/g)).toHaveLength(4);
    expect((result.warnings ?? []).filter((w: any) => JSON.stringify(w).includes('breakpoint'))).toEqual([]);
  });

  // Anthropic returns 400 when the last block carries a mark whose TTL differs from request-level (automatic) caching.
  async function sendWithAutomaticCaching(runProcessor: boolean) {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(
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
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: 'https://gateway.example.com',
      routeThroughMastraGateway: route.routeThroughMastraGateway,
      credentialStore: fakeStore({ anthropic: route.credential }),
    });
    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      apiKey: 'test',
    });
    const automatic = { anthropic: { cacheControl: { type: 'ephemeral' } } };
    const list = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
    list.addSystem('Instructions');
    list.add({ role: 'user', content: 'Next question' }, 'input');
    let prompt: any[] = list.get.all.aiV5.prompt();
    if (runProcessor) {
      const processor = new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL });
      prompt =
        processor.processLLMRequest({
          prompt,
          model,
          apiProviderId: model.provider,
          messageList: list,
          tools: {},
          providerOptions: automatic,
          state: {},
        } as any)?.prompt ?? prompt;
    }
    await (model as any).doGenerate({ prompt, providerOptions: automatic });
    return bodies[0];
  }

  it.each([
    ['the processor and the middleware', true],
    ['the middleware alone', false],
  ])('leaves the last block to automatic caching with %s', async (_paths, runProcessor) => {
    const body = await sendWithAutomaticCaching(runProcessor);

    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.messages.at(-1).content.at(-1).cache_control).toBeUndefined();
    expect(body.system.at(-1).cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('sends two 1h breakpoints by default', async () => {
    expect(await sentCacheControls()).toEqual([
      '"cache_control":{"type":"ephemeral","ttl":"1h"}',
      '"cache_control":{"type":"ephemeral","ttl":"1h"}',
    ]);
  });

  it('sends one 5m breakpoint with the system scope', async () => {
    expect(await sentCacheControls('system')).toEqual(['"cache_control":{"type":"ephemeral","ttl":"5m"}']);
  });
});

// Observational memory's per-provider `activateAfterIdle` map matches the provider before the
// first `.`. Mastra Code's `anthropic: '1h'` entry only applies if these routes report `anthropic.*`.
describe('Anthropic provider string seen by observational memory', () => {
  it('is anthropic.messages on the API-key route', () => {
    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: 'https://gateway.example.com',
      routeThroughMastraGateway: false,
      credentialStore: fakeStore({ anthropic: { type: 'api_key', key: 'test' } }),
    });

    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      apiKey: 'test',
    });

    expect(model.provider).toBe('anthropic.messages');
  });

  it('is anthropic.messages on the OAuth route through the Mastra gateway', () => {
    const gateway = new MastraCodeGateway({
      mastraGatewayBaseUrl: 'https://gateway.example.com',
      routeThroughMastraGateway: true,
      credentialStore: fakeStore({
        anthropic: { type: 'oauth', access: 'access', refresh: 'refresh', expires: Date.now() + 60_000 },
      }),
    });

    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      apiKey: 'gateway-key',
    });

    expect(model.provider).toBe('anthropic.messages');
  });

  it('is anthropic.messages from opencodeClaudeMaxProvider (test-env branch; production uses the same createAnthropic name)', () => {
    const model = opencodeClaudeMaxProvider('claude-sonnet-4-5') as { provider: string };

    expect(model.provider).toBe('anthropic.messages');
  });
});
