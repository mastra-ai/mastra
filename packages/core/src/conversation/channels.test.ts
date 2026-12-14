import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { Author, Message } from 'chat';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent';
import { Group } from '../group';
import { Mastra } from '../mastra';
import { InMemoryStore } from '../storage/mock';

const alice: Author = { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false };

function agent(id: string, reply: string, metadata?: Record<string, unknown>) {
  return new Agent({
    id,
    name: id,
    metadata,
    instructions: 'test',
    model: new MockLanguageModelV2({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: reply },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ]),
      }),
    }),
  });
}

function message(id: string, threadId: string, text: string): Message {
  return {
    id,
    threadId,
    text,
    formatted: { type: 'root', children: [] },
    raw: {},
    author: alice,
    attachments: [],
    metadata: { dateSent: new Date(0), edited: false },
    isMention: true,
  } as Message;
}

function adapter() {
  return {
    name: 'slack',
    postMessage: vi.fn().mockResolvedValue({ id: 'sent', threadId: 'x', raw: {} }),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
    handleWebhook: vi.fn(),
    initialize: vi.fn().mockResolvedValue(undefined),
    fetchMessages: vi.fn().mockResolvedValue({ messages: [] }),
    encodeThreadId: vi.fn((...parts: string[]) => parts.join(':')),
    decodeThreadId: vi.fn((id: string) => ({ channel: id.split(':')[0], threadTs: id.split(':')[1] })),
    channelIdFromThreadId: vi.fn((id: string) => id.split(':')[0]),
    renderFormatted: vi.fn((text: string) => text),
    fetchThread: vi.fn().mockResolvedValue(null),
    startTyping: vi.fn().mockResolvedValue(undefined),
    parseMessage: vi.fn((raw: unknown) => raw),
    isDM: () => false,
    webClient: { chat: { postMessage: vi.fn().mockResolvedValue({ ok: true, ts: '1' }) } },
    userName: 'launch',
  } as any;
}

describe('group channels', () => {
  it('turns each platform thread into a persisted group conversation and posts agent replies back', async () => {
    const slack = adapter();
    const storage = new InMemoryStore();
    const group = new Group({
      id: 'launch',
      participants: {
        writer: agent('writer', 'Relay: debug offline.', { avatarUrl: 'https://example.com/writer.png' }),
        scout: agent('scout', 'Two rivals.'),
      },
      channels: { adapters: { slack } },
    });
    const mastra = new Mastra({ storage, groups: { launch: group }, logger: false });
    await group.channels!.initialize(mastra, group);

    const sdk = group.channels!.sdk as any;
    await sdk.processMessage(slack, 'C1:100', message('m1', 'C1:100', '@writer tagline please'));
    await vi.waitFor(() =>
      expect(slack.webClient.chat.postMessage).toHaveBeenCalledWith({
        channel: 'C1',
        thread_ts: '100',
        text: 'Relay: debug offline.',
        username: 'writer',
        icon_url: 'https://example.com/writer.png',
      }),
    );
    await sdk.processMessage(slack, 'C1:200', message('m2', 'C1:200', '@scout competitors?'));
    await vi.waitFor(() =>
      expect(slack.webClient.chat.postMessage).toHaveBeenCalledWith({
        channel: 'C1',
        thread_ts: '200',
        text: 'Two rivals.',
        username: 'scout',
      }),
    );
    expect(slack.postMessage).not.toHaveBeenCalled();

    const scoped = mastra.getGroup('launch', { resourceId: 'group:launch' });
    const rooms = await scoped.listConversations();
    expect(rooms.map(r => r.id).sort()).toEqual(['launch:C1:100', 'launch:C1:200']);
    const first = await scoped.getConversation('launch:C1:100');
    expect(first.messages.map(m => `${m.sender}: ${m.content}`)).toEqual([
      'alice: @writer tagline please',
      'writer: Relay: debug offline.',
    ]);
    expect(group.channels!.getWebhookRoutes(group).map(r => r.path)).toEqual(['/groups/launch/channels/slack/webhook']);
  });
});
