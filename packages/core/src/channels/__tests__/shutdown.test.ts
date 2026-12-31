import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { Adapter } from 'chat';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { createTestController } from '../../agent-controller/test-utils';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { AgentChannels } from '../agent-channels';
import { AgentControllerChannels } from '../agent-controller-channels';

// Only the platforms are fake.
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function baseAdapter(name: string) {
  return {
    name,
    userName: 'TestBot',
    chat: undefined as any,
    async initialize(chat: unknown) {
      this.chat = chat;
    },
    postMessage: vi.fn(async (_threadId: string, _content: unknown) => ({ id: 'reply', text: '' })),
    editMessage: async () => {},
    deleteMessage: async () => {},
    addReaction: async () => {},
    removeReaction: async () => {},
    handleWebhook: async () => new Response('ok'),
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

/** Like `@chat-adapter/discord`: a rejected login ends the session normally, and there is no `disconnect()`. */
function discordLike({ loginWorks = true } = {}) {
  const platform = { logins: 0, open: 0 };
  const adapter = {
    ...baseAdapter('discord'),
    async startGatewayListener(
      options: { waitUntil: (session: Promise<unknown>) => void },
      _durationMs: number,
      signal: AbortSignal,
    ) {
      const session = async () => {
        platform.logins++;
        // A macrotask, as a real socket takes, so a loop without a delay can't starve the test runner.
        await new Promise(resolve => setImmediate(resolve));
        if (!loginWorks || signal?.aborted) return;
        platform.open++;
        await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
        platform.open--;
      };
      options.waitUntil(session());
      return new Response('listening');
    },
  };
  return { adapter: adapter as unknown as Adapter, platform };
}

/** Like `@chat-adapter/slack` in socket mode: `initialize()` connects and `disconnect()` closes. */
function slackLike({ connecting = async () => {}, closing = async () => {} } = {}) {
  const platform = { connects: 0, open: 0 };
  const adapter = {
    ...baseAdapter('slack'),
    async initialize(chat: unknown) {
      adapter.chat = chat;
      platform.connects++;
      await connecting();
      platform.open++;
    },
    async disconnect() {
      await closing();
      platform.open = 0;
    },
  };
  return {
    adapter: adapter as unknown as Adapter,
    platform,
    postMessage: adapter.postMessage,
    chat: () => adapter.chat,
  };
}

function createAgent(adapters: Record<string, Adapter>, beforeAnswer: () => Promise<void> = async () => {}) {
  return new Agent({
    id: 'bot',
    name: 'bot',
    instructions: 'Answer briefly.',
    memory: new MockMemory({ storage: new InMemoryStore() }),
    model: new MockLanguageModelV2({
      doStream: async () => {
        await beforeAnswer();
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
    channels: {
      adapters: Object.fromEntries(Object.entries(adapters).map(([k, adapter]) => [k, { adapter, streaming: false }])),
    },
    durable: { executionEngine: 'evented' },
  });
}

const running: Mastra[] = [];
function createMastra(config: Record<string, unknown>) {
  const mastra = new Mastra({ logger: false, storage: new InMemoryStore(), ...config }) as Mastra;
  running.push(mastra);
  return mastra;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map(mastra => mastra.shutdown({ drainTimeout: 0 })));
});

/** What a channel provider does to connect another platform to an agent. */
async function addPlatform(mastra: Mastra, agent: Agent, adapters: Record<string, Adapter>) {
  const existing = agent.getChannels()!.channelConfig;
  const channels = new AgentChannels({ ...existing, adapters: { ...existing.adapters, ...adapters } });
  agent.setChannels(channels);
  await channels.initialize(mastra);
}

it('waits before trying a rejected login again', async () => {
  const discord = discordLike({ loginWorks: false });
  createMastra({ agents: { bot: createAgent({ discord: discord.adapter }) } });

  await vi.waitFor(() => expect(discord.platform.logins).toBeGreaterThan(0));
  await wait(200);

  expect(discord.platform.logins).toBe(1);
});

describe('mastra.shutdown()', () => {
  it('stops receiving, lets the running reply post, then disconnects', async () => {
    const answer = Promise.withResolvers<void>();
    const modelCalled = Promise.withResolvers<void>();
    const discord = discordLike();
    const slack = slackLike();
    const agent = createAgent({ discord: discord.adapter, slack: slack.adapter }, async () => {
      modelCalled.resolve();
      await answer.promise;
    });
    const mastra = createMastra({ agents: { bot: agent } });
    await mastra.startWorkers();
    await vi.waitFor(() => expect([discord.platform.open, slack.platform.open]).toEqual([1, 1]));
    slack.postMessage.mockImplementation(async () => {
      expect(slack.platform.open).toBe(1);
      return { id: 'reply', text: '' };
    });

    const delivery = slack.chat().processMessage(slack.adapter, 'C1:thread', {
      id: 'inbound-1',
      threadId: 'C1:thread',
      text: '@TestBot hello',
      formatted: { type: 'root', children: [] },
      raw: {},
      attachments: [],
      author: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
      metadata: { dateSent: new Date(), edited: false },
      isMention: true,
    });
    await modelCalled.promise;
    const shutdown = mastra.shutdown({ drainTimeout: 5_000 });
    await vi.waitFor(() => expect(discord.platform.open).toBe(0));
    expect(slack.platform.open).toBe(1);
    expect(slack.postMessage).not.toHaveBeenCalled();

    answer.resolve();
    await Promise.all([shutdown, delivery]);

    expect(slack.postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(slack.postMessage.mock.calls)).toContain('Here is your answer');
    expect(slack.platform.open).toBe(0);
  });

  it('leaves nothing connected when the channels are still starting', async () => {
    const connected = Promise.withResolvers<void>();
    const slack = slackLike({ connecting: () => connected.promise });
    const discord = discordLike();
    const mastra = createMastra({
      agents: { bot: createAgent({ slack: slack.adapter, discord: discord.adapter }) },
    });
    await vi.waitFor(() => expect(slack.platform.connects).toBe(1));

    const shutdown = mastra.shutdown({ drainTimeout: 0 });
    await wait(20);
    connected.resolve();
    await shutdown;

    expect(slack.platform.open).toBe(0);
    expect(discord.platform.logins).toBe(0);
  });

  it('connects nothing for a platform added afterwards', async () => {
    const agent = createAgent({ discord: discordLike().adapter });
    const mastra = createMastra({ agents: { bot: agent } });
    await mastra.shutdown({ drainTimeout: 0 });

    const slack = slackLike();
    await addPlatform(mastra, agent, { slack: slack.adapter });

    expect(slack.platform.connects).toBe(0);
  });

  it('does not wait forever for a platform that never closes', async () => {
    const slack = slackLike({ closing: () => new Promise(() => {}) });
    const mastra = createMastra({ agents: { bot: createAgent({ slack: slack.adapter }) } });
    await vi.waitFor(() => expect(slack.platform.open).toBe(1));

    const startedAt = Date.now();
    await mastra.shutdown({ drainTimeout: 0 });

    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });
});

describe('adding a platform to a running agent', () => {
  it('leaves one gateway open, which shutdown stops', async () => {
    const discord = discordLike();
    const agent = createAgent({ discord: discord.adapter });
    const mastra = createMastra({ agents: { bot: agent } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    await addPlatform(mastra, agent, { slack: slackLike().adapter });
    await vi.waitFor(() => expect(discord.platform.logins).toBe(2));
    await wait(20);
    expect(discord.platform.open).toBe(1);

    await mastra.shutdown({ drainTimeout: 0 });
    await wait(20);
    expect(discord.platform.open).toBe(0);
  });

  it('leaves one gateway open for an agent controller too', async () => {
    const discord = discordLike();
    const controller = createTestController({
      storage: new InMemoryStore(),
      channels: { adapters: { discord: discord.adapter } },
    });
    const mastra = createMastra({ agentControllers: { controller } });
    await vi.waitFor(() => expect(discord.platform.open).toBe(1));

    const existing = controller.getChannels()!.channelConfig;
    const channels = new AgentControllerChannels({
      ...existing,
      adapters: { ...existing.adapters, slack: slackLike().adapter },
    });
    controller.setChannels(channels);
    await channels.initialize(mastra);
    await vi.waitFor(() => expect(discord.platform.logins).toBe(2));
    await wait(20);

    expect(discord.platform.open).toBe(1);
  });
});
