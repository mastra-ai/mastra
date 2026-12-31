import { MessageList } from '@mastra/core/agent';
import { AnthropicCacheProcessor } from '@mastra/core/processors';
import type { InputProcessor } from '@mastra/core/processors';
import { InMemoryStore } from '@mastra/core/storage';
import { ObservationalMemory } from '@mastra/memory/processors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraCodeGateway } from '../../agents/mastracode-gateway.js';
import type { AuthCredential, CredentialStore } from '../../auth/types.js';
import {
  ANTHROPIC_PROMPT_CACHE_TTL,
  createAnthropicCacheProcessor,
  dropPromptCacheMarksMiddleware,
} from '../anthropic-prompt-cache.js';
import { opencodeClaudeMaxProvider } from '../claude-max.js';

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

async function runProcessor(processor: InputProcessor, prompt: any[]) {
  const args = {
    prompt,
    model: { provider: 'anthropic.messages', modelId: 'claude-sonnet-5-5' },
    apiProviderId: 'anthropic.messages',
    messageList: new MessageList(),
    tools: {},
    state: {},
  } as any;
  return ((await processor.processLLMRequest!(args))?.prompt ?? prompt) as any[];
}

describe('createAnthropicCacheProcessor', () => {
  it('conversation scope writes 1h breakpoints on the last system message and the last prompt message only', async () => {
    const out = await runProcessor(createAnthropicCacheProcessor()!, conversationPrompt());

    expect(out[0].providerOptions).toBeUndefined();
    expect(out[1].providerOptions).toEqual(oneHourCache);
    expect(out[2].content[0].providerOptions).toBeUndefined();
    expect(out[3].content[0].providerOptions).toBeUndefined();
    expect(out[4].content[0].providerOptions).toBeUndefined();
    expect(out[4].content[1].providerOptions).toEqual(oneHourCache);
  });

  it('system scope writes one 5m breakpoint on the last system message and leaves the messages uncached', async () => {
    const out = await runProcessor(createAnthropicCacheProcessor({ scope: 'system' })!, conversationPrompt());

    expect(out[0].providerOptions).toBeUndefined();
    expect(out[1].providerOptions).toEqual(fiveMinuteCache);
    for (const message of out.slice(2)) {
      for (const part of message.content) expect(part.providerOptions).toBeUndefined();
    }
  });
});

describe('dropPromptCacheMarksMiddleware', () => {
  it('drops message and part marks, keeping their other Anthropic options, tool marks and request-level caching', async () => {
    const prompt: any[] = conversationPrompt();
    prompt[1] = { ...prompt[1], providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' }, other: 1 } } };
    prompt[4] = {
      ...prompt[4],
      content: [
        prompt[4].content[0],
        { ...prompt[4].content[1], providerOptions: { anthropic: { cache_control: {} } } },
      ],
    };
    const tools = [{ type: 'function', name: 'lookup', inputSchema: {}, providerOptions: fiveMinuteCache }];

    const out = (await dropPromptCacheMarksMiddleware.transformParams!({
      params: { prompt, tools, providerOptions: fiveMinuteCache },
      type: 'stream',
    } as any)) as any;

    expect(out.prompt[1].providerOptions).toEqual({ anthropic: { other: 1 } });
    expect(out.prompt[4].content[1].providerOptions).toEqual({ anthropic: {} });
    expect(out.prompt[0]).toBe(prompt[0]);
    expect(out.tools[0].providerOptions).toEqual(fiveMinuteCache);
    expect(out.providerOptions).toEqual(fiveMinuteCache);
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

  async function sentCacheControls(scope?: 'conversation' | 'system') {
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
      credentialStore: fakeStore({ anthropic: route.credential }),
    });
    const model = gateway.resolveLanguageModel({
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      apiKey: 'test',
    });

    // The route's model adds no marks of its own; the agent's cache processor places them all.
    const prompt = await runProcessor(createAnthropicCacheProcessor({ scope })!, [
      { role: 'system', content: 'Observer instructions' },
      { role: 'user', content: [{ type: 'text', text: 'Messages to observe' }] },
    ]);
    await (model as any).doGenerate({ prompt });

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

  // Two caller marks and automatic caching leave the processor one slot: Anthropic rejects or drops a fifth mark.
  it('sends at most four marks with caller marks and automatic caching', async () => {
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
  async function sendWithAutomaticCaching(withProcessor: boolean) {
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
    if (withProcessor) {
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

  it('leaves the last block to automatic caching', async () => {
    const body = await sendWithAutomaticCaching(true);

    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(body.messages.at(-1).content.at(-1).cache_control).toBeUndefined();
    expect(body.system.at(-1).cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  // The agent's cache processor places every prompt mark; a second marker on the model would double-spend slots.
  it('adds no prompt marks of its own', async () => {
    const body = await sendWithAutomaticCaching(false);

    expect(body.cache_control).toEqual({ type: 'ephemeral' });
    expect(JSON.stringify([body.system, body.messages]).includes('cache_control')).toBe(false);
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
