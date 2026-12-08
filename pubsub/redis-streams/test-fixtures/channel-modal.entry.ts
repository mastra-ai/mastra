import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { AgentChannels } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { LibSQLStore } from '@mastra/libsql';
import { createClient } from 'redis';
import { nodeRedisPreset, RedisServerCache } from '../../../stores/redis/src/cache';
import { RedisStreamsPubSub } from '../src/index.ts';

// One Slack app behind a load balancer. Worker `a` opens a modal from a thread; the user's submit
// lands on worker `b`, which must still know the thread. Unless CACHE=local, both share a
// RedisServerCache.
const role = process.env.ROLE!;
const ledger = process.env.LEDGER!;
const prefix = process.env.KEY_PREFIX!;
const THREAD_ID = 'slack:C1:1700000000.000100';

const ok = async () => undefined;
const adapter = {
  name: 'slack',
  userName: 'TestBot',
  postMessage: async () => ({ id: `sent-${role}`, text: 'hi' }),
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
  channelIdFromThreadId: (id: string) => id.split(':').slice(0, 2).join(':'),
  renderFormatted: (text: string) => text,
  parseMessage: (raw: unknown) => raw,
  isDM: () => false,
};

const cacheClient = createClient({ url: process.env.REDIS_URL });
await cacheClient.connect();

const storage = new LibSQLStore({ id: `channel-modal-${role}`, url: process.env.STORAGE_URL! });
const channels = new AgentChannels({ adapters: { slack: adapter as any } });
const agent = new Agent({
  id: 'slack-bot',
  name: 'slack-bot',
  instructions: 'Reply.',
  model: 'openai/gpt-4o-mini',
  memory: new MockMemory({ storage }),
  channels,
});
const mastra = new Mastra({
  logger: false,
  agents: { 'slack-bot': agent },
  storage,
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL, keyPrefix: prefix }),
  ...(process.env.CACHE === 'local'
    ? {}
    : {
        cache: new RedisServerCache(
          { client: cacheClient as any },
          { ...nodeRedisPreset, keyPrefix: `${prefix}:cache:` },
        ),
      }),
  workers: false,
});
await channels.initialize(mastra);
const sdk = channels.sdk as any;

console.log('ready');
// Worker `a` marks the context stored; the submit on `b` only arrives after that.
const stored = `${ledger}.stored`;
if (role === 'a') {
  await sdk.storeModalContext('slack', process.env.CONTEXT_ID, sdk.thread(THREAD_ID));
  writeFileSync(stored, '');
} else {
  while (!existsSync(stored)) await new Promise(resolve => setTimeout(resolve, 50));
  sdk.onModalSubmit('feedback', async (event: any) => {
    appendFileSync(ledger, `submit:${event.relatedThread?.id ?? 'none'}\n`);
  });
  await sdk.processModalSubmit(
    {
      adapter,
      callbackId: 'feedback',
      viewId: 'V1',
      values: {},
      user: { userId: 'U1', userName: 'alice', fullName: 'Alice', isBot: false, isMe: false },
      raw: {},
    },
    process.env.CONTEXT_ID,
  );
}
await cacheClient.quit();
console.log('done');
process.exit(0);
