import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { Adapter, Message } from 'chat';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { createEventedAgent } from '../../agent/durable';
import { createTestController } from '../../agent-controller/test-utils';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { AgentChannels } from '../agent-channels';

// Only the platform is fake. Every session ends on a macrotask, as a real socket
// does, so a loop that reconnects without a delay cannot starve the test runner.
const macrotask = () => new Promise<void>(resolve => setImmediate(resolve));
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** What the platform sees of one adapter. */
class Platform {
  connects = 0;
  open = 0;
  maxOpen = 0;

  connect() {
    this.connects++;
    this.open++;
    this.maxOpen = Math.max(this.maxOpen, this.open);
  }
}

type ChatIngress = { processMessage(adapter: unknown, threadId: string, message: Message): Promise<void> };

function mention(id: string): Message {
  return {
    id,
    threadId: 'C1:thread',
    text: '@TestBot hello',
    formatted: { type: 'root', children: [] },
    raw: {},
    attachments: [],
    author: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
    metadata: { dateSent: new Date(), edited: false },
    isMention: true,
  } as unknown as Message;
}

function baseAdapter(name: string) {
  return {
    name,
    userName: 'TestBot',
    postMessage: vi.fn(async () => ({ id: 'reply', text: '' })),
    editMessage: async () => {},
    deleteMessage: async () => {},
    addReaction: async () => {},
    removeReaction: async () => {},
    handleWebhook: async () => new Response('ok'),
    /** What an adapter dispatches to; every `initialize()` replaces it. */
    chat: undefined as unknown as ChatIngress,
    async initialize(chat: ChatIngress) {
      this.chat = chat;
    },
    fetchMessages: async () => ({ messages: [] }),
    encodeThreadId: (...parts: string[]) => parts.join(':'),
    decodeThreadId: (id: string) => id.split(':'),
    channelIdFromThreadId: (id: string) => id.split(':').slice(0, 1).join(':'),
    renderFormatted: (text: string) => text,
    fetchThread: async () => null,
    startTyping: async () => {},
    parseMessage: (raw: unknown) => raw,
    isDM: () => false,
  };
}

const asAdapter = (adapter: ReturnType<typeof baseAdapter>) => adapter as unknown as Adapter;

/**
 * Like `@chat-adapter/discord`: login errors end the session normally, and the
 * abort signal is only read once the login resolved.
 */
function gatewayAdapter(name: string, login: () => Promise<boolean> = async () => true) {
  const platform = new Platform();
  let logins = 0;
  const adapter = {
    ...baseAdapter(name),
    async startGatewayListener(
      options: { waitUntil: (session: Promise<unknown>) => void },
      _durationMs?: number,
      signal?: AbortSignal,
    ) {
      logins++;
      options.waitUntil(
        (async () => {
          await macrotask();
          if (!(await login())) return;
          platform.connect();
          await new Promise<void>(resolve => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          platform.open--;
        })(),
      );
      return new Response('listening');
    },
  };
  return {
    adapter: asAdapter(adapter),
    platform,
    logins: () => logins,
    /** A user's message, delivered to every open session. Returns the replies to it. */
    async receive(id: string) {
      adapter.postMessage.mockClear();
      const deliveries = Array.from({ length: platform.open }, () =>
        adapter.chat.processMessage(adapter, 'C1:thread', mention(id)),
      );
      await Promise.all(deliveries);
      return adapter.postMessage.mock.calls.filter(call => JSON.stringify(call).includes('Here is your answer'));
    },
  };
}

/**
 * Copies `@photon-ai/chat-adapter-imessage` 3.2.1, which is too large for a test dependency:
 * `initialize()` creates a new message pump, and the abort handler stops whichever pump is
 * current, not the one its session started.
 */
function pumpAdapter(name: string) {
  const platform = new Platform();
  const createPump = () => {
    let streaming = false;
    return {
      ensureRunning() {
        if (streaming) return;
        streaming = true;
        platform.connect();
      },
      stop() {
        if (!streaming) return;
        streaming = false;
        platform.open--;
      },
    };
  };
  let pump = createPump();
  const adapter = {
    ...baseAdapter(name),
    async initialize() {
      await macrotask();
      pump = createPump();
    },
    async startGatewayListener(
      options: { waitUntil: (session: Promise<unknown>) => void },
      _durationMs: number,
      signal: AbortSignal,
    ) {
      pump.ensureRunning();
      options.waitUntil(
        new Promise<void>(resolve => {
          signal.addEventListener('abort', () => {
            pump.stop();
            resolve();
          });
        }),
      );
      return new Response('listening');
    },
  };
  return { adapter: asAdapter(adapter), platform };
}

/** Like `@chat-adapter/slack` in socket mode: a second `initialize()` opens another socket and forgets the first. */
function socketAdapter(name: string, beforeConnect: () => Promise<void> = macrotask) {
  const platform = new Platform();
  let socket: { open: boolean } | undefined;
  const adapter = {
    ...baseAdapter(name),
    async initialize() {
      await beforeConnect();
      socket = { open: true };
      platform.connect();
    },
    async disconnect() {
      const current = socket;
      await macrotask();
      if (!current?.open) return;
      current.open = false;
      platform.open--;
      socket = undefined;
    },
  };
  return { adapter: asAdapter(adapter), platform };
}

/** Like `@chat-adapter/telegram` when polling: `disconnect()` waits for the update being handled. */
function pollingAdapter(name: string) {
  const platform = new Platform();
  let active = false;
  let loop: Promise<void> | undefined;
  let handling: Promise<void> | undefined;
  const poll = async () => {
    platform.connect();
    while (active) {
      await wait(5);
      await handling;
    }
    platform.open--;
  };
  const adapter = {
    ...baseAdapter(name),
    get isPolling() {
      return active;
    },
    async initialize() {
      await macrotask();
      if (active) return;
      active = true;
      loop = poll().finally(() => {
        active = false;
      });
    },
    async disconnect() {
      if (!active) return;
      active = false;
      await loop;
    },
  };
  return {
    adapter: asAdapter(adapter),
    platform,
    handle: (work: Promise<void>) => {
      handling = work;
    },
  };
}

function createAgent(id: string, adapters?: Record<string, unknown>, onModelCall?: () => Promise<void>) {
  return new Agent({
    id,
    name: id,
    instructions: 'Answer briefly.',
    memory: new MockMemory({ storage: new InMemoryStore() }),
    model: new MockLanguageModelV2({
      doStream: async () => {
        await onModelCall?.();
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'r-1', modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start', id: 't-1' },
            { type: 'text-delta', id: 't-1', delta: 'Here is your answer' },
            { type: 'text-end', id: 't-1' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      },
    }),
    ...(adapters ? { channels: { adapters: adapters as Record<string, Adapter> } } : {}),
  });
}

/** What every channel provider does to connect its platform to an agent. */
async function connectProvider(
  mastra: Mastra<any, any, any, any, any, any, any, any, any, any>,
  agent: Agent,
  adapters: Record<string, Adapter>,
) {
  const existing = agent.getChannels()?.channelConfig;
  const channels = new AgentChannels({ ...existing, adapters: { ...existing?.adapters, ...adapters } });
  agent.setChannels(channels);
  await channels.initialize(mastra as Mastra);
  return channels;
}

function brokenAdapter() {
  return asAdapter({
    ...baseAdapter('broken'),
    initialize: async () => {
      await wait(20);
      throw new Error('invalid token');
    },
  });
}

/** Calls the generated webhook route of an agent's platform. */
async function callWebhook(mastra: Mastra, platform: string): Promise<Response> {
  const route = mastra.getServer()!.apiRoutes!.find(({ path }) => path.endsWith(`/${platform}/webhook`))!;
  const handler = await (route as any).createHandler({ mastra });
  return handler({
    req: { raw: new Request('http://localhost', { method: 'POST' }) },
    json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status }),
  });
}

const running: Mastra[] = [];
function createMastra(config: ConstructorParameters<typeof Mastra>[0]) {
  const mastra = new Mastra({ logger: false, storage: new InMemoryStore(), ...config }) as Mastra;
  running.push(mastra);
  return mastra;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(running.splice(0).map(mastra => mastra.shutdown({ drainTimeout: 0 })));
});

describe('channel connections', () => {
  // The adapter swallows login errors, so each rejected login looked like a session
  // that ended and was replaced at once.
  it('does not hammer the platform when the bot login is rejected', async () => {
    const bot = gatewayAdapter('discord', async () => false);
    createMastra({ agents: { bot: createAgent('bot', { discord: bot.adapter }) } });

    await vi.waitFor(() => expect(bot.logins()).toBeGreaterThan(0));
    await wait(200);

    expect(bot.logins()).toBe(1);
  });

  it('never connects an adapter with gateway: false', async () => {
    const bot = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: { adapter: bot.adapter, gateway: false } });
    const mastra = createMastra({ agents: { agent } });

    await agent.getChannels()!.initialize(mastra);
    await wait(50);

    expect(bot.logins()).toBe(0);
  });
});

describe('mastra.shutdown()', () => {
  it('closes gateway, socket and polling connections', async () => {
    const adapters = {
      discord: gatewayAdapter('discord'),
      slack: socketAdapter('slack'),
      telegram: pollingAdapter('telegram'),
    };
    const agent = createAgent('bot', {
      discord: adapters.discord.adapter,
      slack: adapters.slack.adapter,
      telegram: adapters.telegram.adapter,
    });
    const mastra = createMastra({ agents: { agent } });
    const open = () => Object.values(adapters).map(({ platform }) => platform.open);
    await vi.waitFor(() => expect(open()).toEqual([1, 1, 1]));

    await mastra.shutdown({ drainTimeout: 0 });

    expect(open()).toEqual([0, 0, 0]);
  });

  it('leaves nothing connected when the channels are still starting', async () => {
    const gate = Promise.withResolvers<void>();
    const connecting = vi.fn(() => gate.promise);
    const slack = socketAdapter('slack', connecting);
    const discord = gatewayAdapter('discord');
    const agent = createAgent('bot', { slack: slack.adapter, discord: discord.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(connecting).toHaveBeenCalled());

    const shutdown = mastra.shutdown({ drainTimeout: 0 });
    await wait(20);
    gate.resolve();
    await shutdown;
    await wait(50);

    expect(slack.platform.connects).toBe(1);
    expect(slack.platform.open).toBe(0);
    expect(discord.logins()).toBe(0);
  });

  it('connects nothing for a provider that initializes afterwards', async () => {
    const agent = createAgent('bot');
    const mastra = createMastra({ agents: { agent } });
    await mastra.shutdown({ drainTimeout: 0 });

    const slack = socketAdapter('slack');
    const discord = gatewayAdapter('discord');
    await connectProvider(mastra, agent, { slack: slack.adapter, discord: discord.adapter });
    await wait(50);

    expect(slack.platform.connects).toBe(0);
    expect(discord.logins()).toBe(0);
  });

  it('does not wait for a login that hangs, and drops it if it succeeds later', async () => {
    const login = Promise.withResolvers<boolean>();
    const bot = gatewayAdapter('discord', () => login.promise);
    const mastra = createMastra({ agents: { bot: createAgent('bot', { discord: bot.adapter }) } });
    await vi.waitFor(() => expect(bot.logins()).toBe(1));

    const startedAt = Date.now();
    await mastra.shutdown({ drainTimeout: 0 });
    expect(Date.now() - startedAt).toBeLessThan(4_000);

    login.resolve(true);
    await wait(50);
    expect(bot.logins()).toBe(1);
    expect(bot.platform.open).toBe(0);
  });

  it('ends a retry that is waiting to reconnect', async () => {
    const bot = gatewayAdapter('discord', async () => false);
    const mastra = createMastra({ agents: { bot: createAgent('bot', { discord: bot.adapter }) } });
    await vi.waitFor(() => expect(bot.logins()).toBeGreaterThan(0));
    await wait(20);

    const startedAt = Date.now();
    await mastra.shutdown({ drainTimeout: 0 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    const logins = bot.logins();
    await wait(100);
    expect(bot.logins()).toBe(logins);
  });

  it('still posts the reply of an evented run that finishes while draining', async () => {
    const gate = Promise.withResolvers<void>();
    const slack = socketAdapter('slack');
    const post = (slack.adapter as unknown as ReturnType<typeof baseAdapter>).postMessage;
    const model = vi.fn(() => gate.promise);
    const inner = createAgent('bot', { slack: { adapter: slack.adapter, streaming: false } }, model);
    const agent = createEventedAgent({ agent: inner });
    const mastra = createMastra({ agents: { agent } });
    await mastra.startWorkers();
    const channels = inner.getChannels()!;
    await channels.initialize(mastra);

    const sdk = channels.sdk as unknown as ChatIngress;
    const delivery = sdk.processMessage(slack.adapter, 'C1:thread', mention('inbound-1'));
    // The first evented run of a process can take more than a second to reach the model.
    await vi.waitFor(() => expect(model).toHaveBeenCalled(), { timeout: 10_000 });

    const shutdown = mastra.shutdown({ drainTimeout: 5_000 });
    await wait(50);
    expect(post).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([shutdown, delivery]);

    expect(JSON.stringify(post.mock.calls)).toContain('Here is your answer');
  });
});

describe('connecting another platform to an agent', () => {
  it('leaves one gateway session, which answers a message once', async () => {
    const discord = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: discord.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    await connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });
    await vi.waitFor(() => expect(discord.platform.connects).toBe(2));
    await wait(20);

    expect(discord.platform.open).toBe(1);
    expect(discord.platform.maxOpen).toBe(1);
    expect(await discord.receive('m-1')).toHaveLength(1);
  });

  it('opens the next session without waiting longer for a login that hangs, and drops the old one', async () => {
    const hung = Promise.withResolvers<boolean>();
    let logins = 0;
    const discord = gatewayAdapter('discord', () => (++logins === 1 ? hung.promise : Promise.resolve(true)));
    const agent = createAgent('bot', { discord: discord.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(logins).toBe(1));

    await connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    hung.resolve(true);
    await vi.waitFor(() => expect(discord.platform.connects).toBe(2));
    await wait(20);
    expect(discord.platform.open).toBe(1);
  });

  it('can still stop an iMessage stream opened before the replacement', async () => {
    const imessage = pumpAdapter('imessage');
    const agent = createAgent('bot', { imessage: imessage.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(imessage.platform.open).toBe(1));

    await connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });
    await vi.waitFor(() => expect(imessage.platform.connects).toBe(2));
    expect(imessage.platform.maxOpen).toBe(1);

    await mastra.shutdown({ drainTimeout: 0 });
    expect(imessage.platform.open).toBe(0);
  });

  it('closes a socket before opening it again', async () => {
    const slack = socketAdapter('slack');
    const agent = createAgent('bot', { slack: slack.adapter });
    const mastra = createMastra({ agents: { agent } });

    // Right away, as a provider restoring its installations at boot does.
    await connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });

    expect(slack.platform.connects).toBe(2);
    expect(slack.platform.maxOpen).toBe(1);
    expect(slack.platform.open).toBe(1);
  });

  it('keeps the webhook routes of the first instance working', async () => {
    const slack = socketAdapter('slack');
    const agent = createAgent('bot', { slack: slack.adapter });
    const mastra = createMastra({ agents: { agent } });

    await connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });

    expect((await callWebhook(mastra, 'slack')).status).toBe(200);
    expect(slack.platform.connects).toBe(2);
  });

  it('replaces an adapter the agent already had for that platform', async () => {
    const own = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: own.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(own.platform.open).toBe(1));

    const openAtLogin: number[] = [];
    const provided = gatewayAdapter('discord', async () => {
      openAtLogin.push(own.platform.open);
      return true;
    });
    await connectProvider(mastra, agent, { discord: provided.adapter });
    await vi.waitFor(() => expect(provided.platform.open).toBe(1));

    expect(openAtLogin).toEqual([0]);
    expect(own.platform.open).toBe(0);
  });

  // A provider restoring its installation at boot overlaps the agent's own start.
  it('keeps the newest adapter when an older instance finishes starting later', async () => {
    const own = gatewayAdapter('discord');
    const provided = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: own.adapter });
    const mastra = createMastra({ agents: { agent } });
    await connectProvider(mastra, agent, { discord: provided.adapter });

    await vi.waitFor(() => expect(provided.platform.open).toBe(1));
    await wait(50);
    expect([own.platform.open, provided.platform.open]).toEqual([0, 1]);
  });

  it('keeps the gateway online while a socket is slow to close', async () => {
    const discord = gatewayAdapter('discord');
    const slack = socketAdapter('slack');
    const agent = createAgent('bot', { discord: discord.adapter, slack: slack.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect([discord.platform.open, slack.platform.open]).toEqual([1, 1]));
    const disconnect = slack.adapter.disconnect!.bind(slack.adapter);
    const closing = Promise.withResolvers<void>();
    vi.spyOn(slack.adapter, 'disconnect').mockImplementation(async () => {
      closing.resolve();
      await wait(500);
      await disconnect();
    });

    const added = connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });
    await closing.promise;
    await wait(300);
    expect(discord.platform.open).toBe(1);

    await added;
    await vi.waitFor(() => expect(discord.platform.connects).toBe(2));
    expect([discord.platform.maxOpen, slack.platform.maxOpen]).toEqual([1, 1]);
  });

  it('keeps every other platform available while Telegram is handling a long message', async () => {
    const telegram = pollingAdapter('telegram');
    const discord = gatewayAdapter('discord');
    const agent = createAgent('bot', { telegram: telegram.adapter, discord: discord.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect([telegram.platform.open, discord.platform.open]).toEqual([1, 1]));
    const work = Promise.withResolvers<void>();
    telegram.handle(work.promise);
    await wait(20);

    const startedAt = Date.now();
    const channels = await connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) });
    const [own, added] = await Promise.all([
      callWebhook(mastra, 'discord'),
      channels.handleWebhookEvent('teams', new Request('http://localhost', { method: 'POST' })),
    ]);
    expect([own.status, added.status]).toEqual([200, 200]);
    await vi.waitFor(() => expect(discord.platform.connects).toBe(2));
    expect(await discord.receive('m-1')).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(1_500);

    work.resolve();
    await wait(50);
    expect(telegram.platform.connects).toBe(1);
    expect(telegram.platform.open).toBe(1);
  });
});

describe('when a platform fails to start', () => {
  async function connectedAgent(discord = gatewayAdapter('discord')) {
    const slack = socketAdapter('slack');
    const telegram = pollingAdapter('telegram');
    const agent = createAgent('bot', { discord: discord.adapter, slack: slack.adapter, telegram: telegram.adapter });
    const storage = new InMemoryStore();
    const mastra = createMastra({ agents: { agent }, storage });
    const open = () => [discord.platform.open, slack.platform.open, telegram.platform.open];
    await vi.waitFor(() => expect(open()).toEqual([1, 1, 1]));
    return { agent, mastra, storage, discord, slack, telegram, open };
  }

  it('keeps the platforms the agent already had connected and answering', async () => {
    const { agent, mastra, discord, telegram, open } = await connectedAgent();

    await expect(connectProvider(mastra, agent, { broken: brokenAdapter() })).rejects.toThrow('invalid token');

    await vi.waitFor(() => expect(open()).toEqual([1, 1, 1]));
    await wait(50);
    expect(open()).toEqual([1, 1, 1]);
    expect(discord.platform.maxOpen).toBe(1);
    expect(telegram.platform.connects).toBe(1);
    expect(await discord.receive('m-1')).toHaveLength(1);
    expect((await callWebhook(mastra, 'slack')).status).toBe(200);

    await mastra.shutdown({ drainTimeout: 0 });
    expect(open()).toEqual([0, 0, 0]);
  });

  it('does not touch the open connections when storage fails first', async () => {
    const { agent, mastra, storage, discord, slack, telegram, open } = await connectedAgent();
    vi.spyOn(storage, 'getStore').mockRejectedValueOnce(new Error('database is locked'));

    await expect(connectProvider(mastra, agent, { teams: asAdapter(baseAdapter('teams')) })).rejects.toThrow(
      'database is locked',
    );

    await wait(50);
    expect(open()).toEqual([1, 1, 1]);
    expect([discord, slack, telegram].map(({ platform }) => platform.connects)).toEqual([1, 1, 1]);
    expect(await discord.receive('m-1')).toHaveLength(1);
  });

  it('keeps an iMessage stream that can still be stopped', async () => {
    const imessage = pumpAdapter('imessage');
    const agent = createAgent('bot', { imessage: imessage.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(imessage.platform.open).toBe(1));
    // Fails before iMessage's own `initialize()` has replaced its pump.
    const broken = asAdapter({
      ...baseAdapter('broken'),
      initialize: async () => {
        throw new Error('invalid token');
      },
    });

    await expect(connectProvider(mastra, agent, { broken })).rejects.toThrow('invalid token');
    await wait(50);
    expect(imessage.platform.open).toBe(1);

    await mastra.shutdown({ drainTimeout: 0 });
    expect(imessage.platform.open).toBe(0);
  });

  it.each(['shutdown', 'removeAgent'] as const)('stays disconnected when %s comes while it recovers', async stop => {
    const discord = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: discord.adapter });
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));
    const recovering = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let starts = 0;
    vi.spyOn(discord.adapter, 'initialize').mockImplementation(async () => {
      if (++starts < 2) return;
      recovering.resolve();
      await gate.promise;
    });

    const failed = expect(connectProvider(mastra, agent, { broken: brokenAdapter() })).rejects.toThrow('invalid token');
    await recovering.promise;
    const stopped = stop === 'shutdown' ? mastra.shutdown({ drainTimeout: 0 }) : mastra.removeAgent('agent');
    await wait(20);
    gate.resolve();
    await Promise.all([stopped, failed]);
    await wait(50);

    expect(discord.logins()).toBe(1);
    expect(discord.platform.open).toBe(0);
  });

  it('keeps answering webhooks through the platforms that worked, and can try the failed one again', async () => {
    const teams = asAdapter(baseAdapter('teams'));
    const agent = createAgent('bot', { teams });
    const mastra = createMastra({ agents: { agent } });
    await agent.getChannels()!.initialize(mastra);
    let valid = false;
    const start = vi.fn(async () => {
      if (!valid) throw new Error('invalid token');
    });
    const added = asAdapter({ ...baseAdapter('added'), initialize: start });
    await expect(connectProvider(mastra, agent, { added })).rejects.toThrow('invalid token');

    // Provider routes answer through the agent's current channels, which are the failed ones.
    const channels = agent.getChannels()!;
    const call = async (platform: string) =>
      (await channels.handleWebhookEvent(platform, new Request('http://localhost', { method: 'POST' }))).status;
    expect(channels.adapters.teams).toBe(teams);
    expect(await call('teams')).toBe(200);
    expect(await call('added')).toBe(503);
    expect(start).toHaveBeenCalledTimes(1);

    valid = true;
    await channels.initialize(mastra);
    expect(await call('teams')).toBe(200);
    expect(await call('added')).toBe(200);
  });

  it('leaves a controller its own connection when its backing agent fails to add a platform', async () => {
    const agent = createAgent('bot');
    const shared = socketAdapter('slack');
    const controller = createTestController({
      id: 'controller',
      agent,
      storage: new InMemoryStore(),
      channels: { adapters: { slack: shared.adapter } },
    });
    const mastra = createMastra({ agents: { agent }, agentControllers: { controller } });
    await controller.init();
    await vi.waitFor(() => expect(shared.platform.open).toBe(1));

    await expect(connectProvider(mastra, agent, { broken: brokenAdapter() })).rejects.toThrow('invalid token');
    const request = new Request('http://localhost', { method: 'POST' });
    expect((await controller.getChannels()!.handleWebhookEvent('slack', request)).status).toBe(200);

    mastra.removeAgent('bot');
    await wait(50);
    expect(shared.platform.open).toBe(1);
    expect(shared.platform.maxOpen).toBe(1);
  });

  it('does not keep a failed instance after its agent is removed', async () => {
    const agent = createAgent('bot');
    const mastra = createMastra({ agents: { agent } });
    await expect(connectProvider(mastra, agent, { broken: brokenAdapter() })).rejects.toThrow('invalid token');

    mastra.removeAgent('agent');

    await vi.waitFor(() => expect(mastra.__channelConnections.size).toBe(0));
  });

  it('closes at shutdown what connected after the failure', async () => {
    const slow = socketAdapter('webex', () => wait(100));
    const agent = createAgent('bot');
    const mastra = createMastra({ agents: { agent } });
    await expect(connectProvider(mastra, agent, { webex: slow.adapter, broken: brokenAdapter() })).rejects.toThrow(
      'invalid token',
    );
    await vi.waitFor(() => expect(slow.platform.open).toBe(1));

    await mastra.shutdown({ drainTimeout: 0 });
    expect(slow.platform.open).toBe(0);
  });

  it('answers a webhook with 503 when the start never finishes', async () => {
    const starting = vi.fn(() => new Promise<void>(() => {}));
    const slack = socketAdapter('slack', starting);
    const mastra = createMastra({ agents: { bot: createAgent('bot', { slack: slack.adapter }) } });
    await vi.waitFor(() => expect(starting).toHaveBeenCalled());

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let status: number | undefined;
    void callWebhook(mastra, 'slack').then(response => (status = response.status));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(status).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(status).toBe(503);
  });
});

describe('agents that share or change owners', () => {
  async function agentBackingController() {
    const own = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: own.adapter });
    const shared = socketAdapter('slack');
    const controller = createTestController({
      id: 'controller',
      agent,
      storage: new InMemoryStore(),
      channels: { adapters: { slack: shared.adapter } },
    });
    const mastra = createMastra({ agents: { agent }, agentControllers: { controller } });
    await controller.init();
    const session = await controller.createSession({ id: 's', ownerId: 'o' });
    expect(controller.getCurrentAgent(session).getChannels()).toBe(controller.getChannels());

    const open = () => [own.platform.open, shared.platform.open];
    await vi.waitFor(() => expect(open()).toEqual([1, 1]));
    return { mastra, open };
  }

  it('keeps the channels of an agent that backs a controller connected', async () => {
    const { open } = await agentBackingController();
    await wait(50);
    expect(open()).toEqual([1, 1]);
  });

  it('closes the channels a controller hides on its backing agent at shutdown', async () => {
    const { mastra, open } = await agentBackingController();
    await mastra.shutdown({ drainTimeout: 0 });
    expect(open()).toEqual([0, 0]);
  });

  // The editor evicts a stored agent on every edit and loads it again on demand.
  async function editedStoredAgent() {
    const discord = gatewayAdapter('discord');
    const mastra = createMastra({});
    const before = createAgent('stored-bot');
    mastra.addAgent(before, 'stored-bot', { source: 'stored' });
    await connectProvider(mastra, before, { discord: discord.adapter });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    mastra.removeAgent('stored-bot');
    return { mastra, discord };
  }

  it('keeps a stored agent connected when it is edited', async () => {
    const { discord } = await editedStoredAgent();
    await wait(50);
    expect(discord.platform.open).toBe(1);
  });

  it('connects an edited stored agent once when its provider attaches it again', async () => {
    const { mastra, discord } = await editedStoredAgent();
    const after = createAgent('stored-bot');
    mastra.addAgent(after, 'stored-bot', { source: 'stored' });
    await connectProvider(mastra, after, { discord: discord.adapter });
    await vi.waitFor(() => expect(discord.platform.connects).toBe(2));
    await wait(20);
    expect(discord.platform.open).toBe(1);
  });

  it('disconnects an agent removed from Mastra', async () => {
    const discord = gatewayAdapter('discord');
    const mastra = createMastra({ agents: { bot: createAgent('bot', { discord: discord.adapter }) } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    mastra.removeAgent('bot');

    await vi.waitFor(() => expect(discord.platform.open).toBe(0));
  });

  it('connects the same agent again when it is added back', async () => {
    const discord = gatewayAdapter('discord');
    const slack = socketAdapter('slack');
    const agent = createAgent('bot', { discord: discord.adapter, slack: slack.adapter });
    const mastra = createMastra({ agents: { bot: agent } });
    const open = () => [discord.platform.open, slack.platform.open];
    await vi.waitFor(() => expect(open()).toEqual([1, 1]));

    mastra.removeAgent('bot');
    mastra.addAgent(agent, 'bot');

    await vi.waitFor(() => expect([discord.platform.connects, slack.platform.connects]).toEqual([2, 2]));
    await wait(20);
    expect(open()).toEqual([1, 1]);
    expect(await discord.receive('m-1')).toHaveLength(1);
  });

  it('connects the same agent again in a new Mastra after a shutdown', async () => {
    const discord = gatewayAdapter('discord');
    const agent = createAgent('bot', { discord: discord.adapter });
    const first = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));
    await first.shutdown({ drainTimeout: 0 });

    createMastra({ agents: { agent } });

    await vi.waitFor(() => expect(discord.platform.connects).toBe(2));
    expect(discord.platform.open).toBe(1);
  });

  it('never polls twice when an agent is added back while its message is handled', async () => {
    const telegram = pollingAdapter('telegram');
    const agent = createAgent('bot', { telegram: telegram.adapter });
    const mastra = createMastra({ agents: { bot: agent } });
    await vi.waitFor(() => expect(telegram.platform.open).toBe(1));
    const work = Promise.withResolvers<void>();
    telegram.handle(work.promise);
    await wait(20);

    mastra.removeAgent('bot');
    mastra.addAgent(agent, 'bot');
    await wait(50);
    expect(telegram.platform.connects).toBe(1);
    work.resolve();

    await vi.waitFor(() => expect(telegram.platform.connects).toBe(2));
    await wait(50);
    expect(telegram.platform.maxOpen).toBe(1);
    expect(telegram.platform.open).toBe(1);
  });

  it('never polls twice when an agent moves to another Mastra while its message is handled', async () => {
    const telegram = pollingAdapter('telegram');
    const agent = createAgent('bot', { telegram: telegram.adapter });
    const first = createMastra({ agents: { bot: agent } });
    await vi.waitFor(() => expect(telegram.platform.open).toBe(1));
    const work = Promise.withResolvers<void>();
    telegram.handle(work.promise);
    await wait(20);

    first.removeAgent('bot');
    createMastra({ agents: { bot: agent } });
    await wait(50);
    work.resolve();

    await vi.waitFor(() => expect(telegram.platform.connects).toBe(2));
    await wait(50);
    expect(telegram.platform.maxOpen).toBe(1);
    expect(telegram.platform.open).toBe(1);
  });

  it('keeps an adapter another agent started using while its first agent was switching adapters', async () => {
    const moved = gatewayAdapter('discord');
    const first = createAgent('first', { discord: moved.adapter });
    const second = createAgent('second');
    const mastra = createMastra({ agents: { first, second } });
    await vi.waitFor(() => expect(moved.platform.open).toBe(1));
    const gate = Promise.withResolvers<void>();
    const starting = vi.fn(() => gate.promise);
    const replacement = socketAdapter('discord', starting);

    const switching = connectProvider(mastra, first, { discord: replacement.adapter });
    await vi.waitFor(() => expect(starting).toHaveBeenCalled());
    await connectProvider(mastra, second, { discord: moved.adapter });
    gate.resolve();
    await switching;
    await wait(50);

    expect(moved.platform.open).toBe(1);
  });

  it('still answers a message that is being handled when its platform is disconnected', async () => {
    const discord = gatewayAdapter('discord');
    const handling = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const agent = createAgent('bot');
    const channels = new AgentChannels({
      adapters: { discord: discord.adapter },
      handlers: {
        onMention: async (thread, message, defaultHandler) => {
          handling.resolve();
          await gate.promise;
          await defaultHandler(thread, message);
        },
      },
    });
    agent.setChannels(channels);
    const mastra = createMastra({ agents: { agent } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    const replies = discord.receive('m-1');
    await handling.promise;
    await mastra.__disconnectChannelAdapter(discord.adapter);
    gate.resolve();

    expect(await replies).toHaveLength(1);
    // Removed for good, also when the agent starts again.
    mastra.removeAgent('agent');
    mastra.addAgent(agent, 'agent');
    await wait(50);
    expect(discord.logins()).toBe(1);
    expect(channels.channelConfig.adapters).toEqual({});
  });

  it('waits at shutdown for a removed agent that is still closing', async () => {
    const telegram = pollingAdapter('telegram');
    const mastra = createMastra({ agents: { bot: createAgent('bot', { telegram: telegram.adapter }) } });
    await vi.waitFor(() => expect(telegram.platform.open).toBe(1));
    telegram.handle(wait(300));
    await wait(20);

    mastra.removeAgent('bot');
    await mastra.shutdown({ drainTimeout: 0 });

    expect(telegram.platform.open).toBe(0);
  });

  it('keeps a controller connected when its backing agent is removed from Mastra', async () => {
    const agent = createAgent('bot');
    const shared = socketAdapter('slack');
    const controller = createTestController({
      id: 'controller',
      agent,
      storage: new InMemoryStore(),
      channels: { adapters: { slack: shared.adapter } },
    });
    const mastra = createMastra({ agents: { agent }, agentControllers: { controller } });
    await controller.init();
    await vi.waitFor(() => expect(shared.platform.open).toBe(1));

    mastra.removeAgent('bot');
    await wait(50);

    expect(shared.platform.open).toBe(1);
  });
});
