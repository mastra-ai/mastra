import { Agent } from '@mastra/core/agent';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '@mastra/core/channels';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { PostgresStore } from '@mastra/pg';
import { createClient } from 'redis';
import { z } from 'zod';
import { nodeRedisPreset, RedisServerCache } from '../../../stores/redis/src/cache';
import { RedisStreamsPubSub } from '../src/index.ts';

/**
 * COR-1796: an evented run whose tool needs approval, split across two processes the way a load balancer
 * splits a Slack app. Roles:
 * - `a`: starts the run and reads its stream, so it posts the tool's running card. It stops taking steps
 *   during its model step, so `b` runs the tool step.
 * - `b`: runs the tool step, which posts the approval card, and receives the click (ACTION).
 * Both share Postgres storage, Redis Streams pubsub and, unless CACHE=local, a RedisServerCache. The Slack
 * thread lives in Redis, so either process can edit or delete a message the other posted, as Slack allows.
 */
const role = process.env.ROLE!;
const prefix = process.env.KEY_PREFIX!;
const action = process.env.ACTION!;
const PLATFORM = 'slack';
const THREAD_ID = 'channel-thread';
const RESOURCE_ID = 'channel-user';
const EXTERNAL_THREAD_ID = `${PLATFORM}:C0001:1700000000.000100`;

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();
const key = (name: string) => `${prefix}:${name}`;
const slack = key('slack');

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>, label: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${role}: timed out waiting for ${label}`);
    await sleep(50);
  }
}
const texts = async () => Object.values(await redis.hGetAll(`${slack}:text`));

let posted = 0;
const adapter = {
  name: PLATFORM,
  userName: 'Bot',
  postMessage: async (_threadId: string, content: unknown) => {
    const id = `${role}-${++posted}`;
    await redis.hSet(`${slack}:text`, id, JSON.stringify(content));
    await redis.rPush(slack, JSON.stringify({ id, role, pid: process.pid }));
    return { id, threadId: EXTERNAL_THREAD_ID, raw: {} };
  },
  editMessage: async (_threadId: string, id: string, content: unknown) => {
    await redis.hSet(`${slack}:text`, id, JSON.stringify(content));
    await redis.rPush(`${slack}:edits`, JSON.stringify({ id, role }));
    return { id, threadId: EXTERNAL_THREAD_ID, raw: {} };
  },
  deleteMessage: async (_threadId: string, id: string) => {
    await redis.rPush(`${slack}:deleted`, JSON.stringify({ id, role }));
  },
  addReaction: async () => {},
  removeReaction: async () => {},
  handleWebhook: async () => new Response('ok'),
  initialize: async () => {},
  fetchMessages: async () => ({ messages: [] }),
  encodeThreadId: (...parts: string[]) => parts.join(':'),
  decodeThreadId: (id: string) => id.split(':'),
  channelIdFromThreadId: (id: string) => id.split(':').slice(0, 2).join(':'),
  renderFormatted: (text: string) => text,
  fetchThread: async () => null,
  startTyping: async () => {},
  parseMessage: (raw: unknown) => raw,
  isDM: () => false,
};

let modelCalls = 0;
let entered!: () => void;
const modelEntered = new Promise<void>(resolve => (entered = resolve));
let release!: () => void;
const released = new Promise<void>(resolve => (release = resolve));
const modelStream = (parts: unknown[], finishReason: string) => ({
  stream: new ReadableStream({
    start(controller) {
      for (const part of [{ type: 'stream-start', warnings: [] }, ...parts]) controller.enqueue(part);
      controller.enqueue({ type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      controller.close();
    },
  }),
});
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'channel-approval-card',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt }: { prompt: Array<{ role: string }> }) {
    modelCalls++;
    if (!prompt.some(m => m.role === 'tool')) {
      console.info(`model-step:${JSON.stringify({ role, pid: process.pid })}`);
      entered();
      await released;
      return modelStream([{ type: 'tool-call', toolCallId: 'call-1', toolName: 'deploy', input: '{}' }], 'tool-calls');
    }
    return modelStream(
      [
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'All done.' },
        { type: 'text-end', id: 't' },
      ],
      'stop',
    );
  },
};

const storage = new PostgresStore({
  id: `approval-card-${role}`,
  connectionString: process.env.POSTGRES_CONNECTION_STRING!,
  schemaName: process.env.SCHEMA!,
});
const agent = new Agent({
  id: 'approval-agent',
  name: 'Approval Agent',
  instructions: 'Deploy when asked.',
  model: model as any,
  memory: new MockMemory({ storage }),
  tools: {
    deploy: createTool({
      id: 'deploy',
      description: 'Deploys.',
      inputSchema: z.object({}),
      requireApproval: true,
      execute: async () => {
        console.info(`deployed-on:${role}`);
        if (process.env.TOOL_FAILS === '1') throw new Error('deploy failed');
        return { deployed: role };
      },
    }),
  },
  channels: { adapters: { [PLATFORM]: { adapter: adapter as any, streaming: process.env.STREAMING === '1' } } },
  durable: { executionEngine: 'evented' },
});
const cacheClient = createClient({ url: process.env.REDIS_URL });
await cacheClient.connect();
const pubsub = new RedisStreamsPubSub({ url: process.env.REDIS_URL, keyPrefix: prefix, blockMs: 200 });
const mastra = new Mastra({
  logger: false,
  agents: { 'approval-agent': agent },
  storage,
  pubsub,
  ...(process.env.CACHE === 'local'
    ? {}
    : {
        cache: new RedisServerCache({ client: cacheClient as any }, { ...nodeRedisPreset, keyPrefix: key('cache:') }),
      }),
});
const channels = agent.getChannels() as any;
await channels.initialize(mastra);
console.info(`ready:${process.pid}`);

if (role === 'a') {
  const memoryStore = (await storage.getStore('memory'))!;
  await memoryStore.saveThread({
    thread: {
      id: THREAD_ID,
      resourceId: RESOURCE_ID,
      title: 'a channel conversation',
      metadata: {
        channel_platform: PLATFORM,
        channel_externalThreadId: EXTERNAL_THREAD_ID,
        channel_externalChannelId: `${PLATFORM}:C0001`,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
  await mastra.startWorkers();

  // The render context an inbound Slack message stashes on the run.
  const requestContext = new RequestContext();
  requestContext.set(
    CHAT_CHANNEL_RENDER_CONTEXT_KEY,
    channels._buildRenderContext(channels.chat.thread(EXTERNAL_THREAD_ID), PLATFORM, {}),
  );
  const output = await mastra.getAgent('approval-agent').stream('Deploy it.', {
    memory: { thread: THREAD_ID, resource: RESOURCE_ID },
    requireToolApproval: true,
    maxSteps: 3,
    requestContext,
  });
  void (async () => {
    for await (const chunk of output.fullStream) {
      if (chunk.type === 'error') console.error(`stream-error:${String((chunk.payload as any)?.error)}`);
    }
  })().catch(error => console.error(`stream-failed:${error}`));

  // Hand the rest of the run to `b`: stop taking steps while this model step is open.
  await modelEntered;
  await redis.set(key('model-entered'), '1');
  // `b` starts its workers now, so it can't take the model step, then says go.
  await until(async () => (await redis.get(key('go'))) === '1', 'b to start its workers');
  let unsubscribed!: () => void;
  const workflowsDropped = new Promise<void>(resolve => (unsubscribed = resolve));
  const unsubscribe = pubsub.unsubscribe.bind(pubsub);
  pubsub.unsubscribe = (async (topic: string, ...rest: unknown[]) => {
    const result = await (unsubscribe as any)(topic, ...rest);
    if (topic === 'workflows') unsubscribed();
    return result;
  }) as typeof pubsub.unsubscribe;
  const stopped = mastra.stopWorkers({ drainTimeout: 10_000 });
  await workflowsDropped;
  release();
  await stopped;
  console.info('handed-off');
} else {
  release();
  await until(async () => (await redis.get(key('model-entered'))) === '1', 'a to take the model step');
  await mastra.startWorkers();
  await redis.set(key('go'), '1');

  // Slack delivers the click to this process.
  let card: string | undefined;
  await until(async () => {
    const all = await redis.hGetAll(`${slack}:text`);
    card = Object.keys(all).find(id => id.startsWith('b-') && all[id]!.includes('tool_approve:'));
    return Boolean(card);
  }, 'the approval card');
  await redis.set(key('card'), card!);
  // The card posts before the run's pause is saved, and a click that beats the save is refused (the card
  // stays unanswered), which this scenario isn't about. Click once the run is findable the way the click
  // handler finds it: suspended on this tool call in storage.
  await until(async () => {
    const { runs } = await mastra
      .getAgent('approval-agent')
      .listSuspendedRuns({ threadId: THREAD_ID, resourceId: RESOURCE_ID });
    return runs.some(run => run.toolCalls.some(toolCall => toolCall.toolCallId === 'call-1'));
  }, 'the run to be saved as suspended on call-1');
  await channels.sdk.processAction({
    actionId: `${action}:call-1`,
    adapter: channels.adapters[PLATFORM],
    messageId: card,
    threadId: EXTERNAL_THREAD_ID,
    thread: { id: EXTERNAL_THREAD_ID, channelId: `${PLATFORM}:C0001`, isDM: false },
    user: { userId: 'U1', userName: 'alice', fullName: 'alice', isBot: false, isMe: false },
    raw: {},
  });
  console.info('clicked');
}

await until(async () => (await texts()).some(text => text.includes('All done.')), 'the reply', 60_000);
// Let the last edits and deletes land.
await sleep(1_000);
console.info(`done:${JSON.stringify({ modelCalls })}`);
await mastra.shutdown();
await redis.quit();
await cacheClient.quit().catch(() => {});
process.exit(0);
