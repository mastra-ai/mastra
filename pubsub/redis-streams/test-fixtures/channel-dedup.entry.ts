import { appendFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { AgentChannels } from '@mastra/core/channels';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { LibSQLStore } from '@mastra/libsql';
import { RedisStreamsPubSub } from '../src/index.ts';

// One Slack app behind a load balancer: each process is a worker that shares storage and, unless
// PUBSUB=local, Redis. Slack delivers `app_mention` and `message.channels` for one mention, and the
// load balancer routes each to a different worker. Both deliveries start at GO_AT so they race.
const role = process.env.ROLE!;
const ledger = process.env.LEDGER!;
const record = (what: string) => appendFileSync(ledger, `${what}:${role}\n`);

const THREAD_ID = 'C1:1700000000.000100';

const stream = (chunks: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of [{ type: 'stream-start', warnings: [] }, ...chunks]) controller.enqueue(chunk);
      controller.close();
    },
  });

const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'channel-dedup',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream() {
    record('model');
    return {
      stream: stream([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'hi' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    };
  },
};

const ok = async () => undefined;
const adapter = {
  name: 'slack',
  userName: 'TestBot',
  postMessage: async () => {
    record('post');
    return { id: `sent-${role}`, text: 'hi' };
  },
  editMessage: ok,
  deleteMessage: ok,
  addReaction: ok,
  removeReaction: ok,
  initialize: ok,
  startTyping: ok,
  fetchThread: async () => null,
  fetchMessages: async () => ({ messages: [] }),
  handleWebhook: async () => new Response('ok'),
  encodeThreadId: (...parts: string[]) => parts.join(':'),
  decodeThreadId: (id: string) => id.split(':'),
  channelIdFromThreadId: (id: string) => id.split(':')[0],
  renderFormatted: (text: string) => text,
  parseMessage: (raw: unknown) => raw,
  isDM: () => false,
};

const storage = new LibSQLStore({ id: `channel-dedup-${role}`, url: process.env.STORAGE_URL! });
const channels = new AgentChannels({ adapters: { slack: adapter as any } });
const agent = new Agent({
  id: 'slack-bot',
  name: 'slack-bot',
  instructions: 'Reply.',
  model: model as any,
  memory: new MockMemory({ storage }),
  channels,
});
const mastra = new Mastra({
  logger: false,
  agents: { 'slack-bot': agent },
  storage,
  pubsub:
    process.env.PUBSUB === 'local'
      ? new EventEmitterPubSub()
      : new RedisStreamsPubSub({ url: process.env.REDIS_URL, keyPrefix: process.env.KEY_PREFIX }),
  workers: false,
});
await channels.initialize(mastra);

const message = {
  id: process.env.MESSAGE_ID!,
  threadId: THREAD_ID,
  text: '@TestBot hello',
  formatted: { type: 'root', children: [] },
  raw: { type: role === 'a' ? 'app_mention' : 'message' },
  author: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
  attachments: [],
  metadata: { dateSent: new Date(0), edited: false },
  isMention: true,
};

console.log('ready');
await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(process.env.GO_AT) - Date.now())));
await (channels.sdk as any).processMessage(adapter, THREAD_ID, message);
// Let a run the delivery started reach the model and post its reply.
await new Promise(resolve => setTimeout(resolve, 2000));
console.log('done');
process.exit(0);
