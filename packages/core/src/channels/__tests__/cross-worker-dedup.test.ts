import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { Author, Message } from 'chat';
import { describe, expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { PubSub } from '../../events/pubsub';
import type { Event } from '../../events/types';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { AgentChannels } from '../agent-channels';

// Slack can deliver `app_mention` and `message.channels` for the same mention to
// different workers behind a load balancer. Each worker is its own Mastra
// instance; they share storage and the pubsub backend, nothing else. (#18877)

const THREAD_ID = 'C1:1700000000.000100';
const alice: Author = { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false };

function mention(id: string, raw: Record<string, unknown> = {}): Message {
  return {
    id,
    threadId: THREAD_ID,
    text: '@TestBot hello',
    formatted: { type: 'root', children: [] },
    raw,
    author: alice,
    attachments: [],
    metadata: { dateSent: new Date(0), edited: false },
    isMention: true,
  } as Message;
}

function createMockAdapter() {
  return {
    name: 'slack',
    postMessage: vi.fn().mockResolvedValue({ id: 'sent-1', text: 'ok' }),
    editMessage: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    addReaction: vi.fn().mockResolvedValue(undefined),
    removeReaction: vi.fn().mockResolvedValue(undefined),
    handleWebhook: vi.fn().mockResolvedValue(new Response('ok', { status: 200 })),
    initialize: vi.fn().mockResolvedValue(undefined),
    fetchMessages: vi.fn().mockResolvedValue({ messages: [] }),
    encodeThreadId: vi.fn((...parts: string[]) => parts.join(':')),
    decodeThreadId: vi.fn((id: string) => id.split(':')),
    channelIdFromThreadId: vi.fn((id: string) => id.split(':').slice(0, 1).join(':')),
    renderFormatted: vi.fn((text: string) => text),
    fetchThread: vi.fn().mockResolvedValue(null),
    startTyping: vi.fn().mockResolvedValue(undefined),
    parseMessage: vi.fn((raw: unknown) => raw),
    isDM: () => false,
    userName: 'TestBot',
  } as any;
}

/** A pubsub that cannot lease, like `@mastra/google-cloud-pubsub`. */
class NonLeasingPubSub extends PubSub {
  async publish(_topic: string, _event: Omit<Event, 'id' | 'createdAt'>) {}
  async subscribe() {}
  async unsubscribe() {}
  async flush() {}
}

function createWorker(options: { storage: InMemoryStore; pubsub: PubSub; agentId?: string; logger?: any }) {
  const modelCalls: unknown[] = [];
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      modelCalls.push(prompt);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'id-0', modelId: 'mock', timestamp: new Date(0) },
          { type: 'text-start', id: 't-1' },
          { type: 'text-delta', id: 't-1', delta: 'Hello' },
          { type: 'text-end', id: 't-1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      };
    },
  });
  const adapter = createMockAdapter();
  const channels = new AgentChannels({ adapters: { slack: adapter } });
  const agentId = options.agentId ?? 'slack-bot';
  const agent = new Agent({
    id: agentId,
    name: agentId,
    instructions: 'test',
    model,
    memory: new MockMemory({ storage: options.storage }),
    channels,
  });
  const mastra = new Mastra({
    storage: options.storage,
    pubsub: options.pubsub,
    agents: { [agentId]: agent },
    logger: options.logger ?? false,
  });
  return {
    mastra,
    channels,
    adapter,
    modelCalls,
    deliver: async (message: Message) => {
      await channels.initialize(mastra);
      await (channels.sdk as any).processMessage(adapter, THREAD_ID, message);
    },
  };
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 300));
}

describe('channel message dedup across workers', () => {
  it('runs the agent once when the same Slack message reaches two workers', async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const a = createWorker({ storage, pubsub });
    const b = createWorker({ storage, pubsub });

    await Promise.all([
      a.deliver(mention('1712345678.000100', { type: 'app_mention' })),
      b.deliver(mention('1712345678.000100', { type: 'message' })),
    ]);
    await vi.waitFor(() => expect(a.modelCalls.length + b.modelCalls.length).toBeGreaterThan(0));
    await settle();

    expect(a.modelCalls.length + b.modelCalls.length).toBe(1);
    // A retry of the same message on either worker is still a duplicate.
    await a.deliver(mention('1712345678.000100', { type: 'message' }));
    await b.deliver(mention('1712345678.000100', { type: 'app_mention' }));
    await settle();
    expect(a.modelCalls.length + b.modelCalls.length).toBe(1);
  });

  it('still runs each distinct message once', async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const a = createWorker({ storage, pubsub });
    const b = createWorker({ storage, pubsub });

    await a.deliver(mention('1712345678.000100'));
    await vi.waitFor(() => expect(a.modelCalls).toHaveLength(1));
    await b.deliver(mention('1712345678.000200'));
    await vi.waitFor(() => expect(b.modelCalls).toHaveLength(1));
    await settle();

    expect(a.modelCalls).toHaveLength(1);
    expect(b.modelCalls).toHaveLength(1);
  });

  it('lets two different agents each handle the same message', async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const a = createWorker({ storage, pubsub, agentId: 'bot-a' });
    const b = createWorker({ storage, pubsub, agentId: 'bot-b' });

    await Promise.all([a.deliver(mention('1712345678.000100')), b.deliver(mention('1712345678.000100'))]);
    await vi.waitFor(() => {
      expect(a.modelCalls).toHaveLength(1);
      expect(b.modelCalls).toHaveLength(1);
    });
  });

  it('falls back to per-worker dedup and warns once when the pubsub cannot lease', async () => {
    const storage = new InMemoryStore();
    const pubsub = new NonLeasingPubSub();
    const warn = vi.fn();
    const logger = {
      warn,
      info: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      trackException: vi.fn(),
      child: () => logger,
      getTransports: () => new Map(),
    };
    const a = createWorker({ storage, pubsub, logger });

    await a.deliver(mention('1712345678.000100'));
    await a.deliver(mention('1712345678.000100'));
    await vi.waitFor(() => expect(a.modelCalls).toHaveLength(1));
    await settle();
    expect(a.modelCalls).toHaveLength(1);

    const leaseWarnings = warn.mock.calls.filter(([message]) => String(message).includes('cannot lease'));
    expect(leaseWarnings).toHaveLength(1);
  });
});
