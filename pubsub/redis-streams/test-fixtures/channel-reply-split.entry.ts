import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { createClient } from 'redis';
// Core is imported from source: the reply-mode processors aren't public exports.
// That's also why tsconfig.test.json leaves this file out, as it does the source-importing tests.
import { Agent } from '../../../packages/core/src/agent/index.ts';
import type { ChatChannelRenderContext } from '../../../packages/core/src/channels/output-processor.ts';
import { ChannelReplyModeProcessor } from '../../../packages/core/src/channels/reply-mode.ts';
import { ChannelReplyStreamProcessor, createChannelReplyTool } from '../../../packages/core/src/channels/reply-tool.ts';
import { markNewChannelThread } from '../../../packages/core/src/channels/thread-link-processor.ts';
import { Mastra } from '../../../packages/core/src/mastra/index.ts';
import { RequestContext } from '../../../packages/core/src/request-context/index.ts';
import { OrchestrationWorker } from '../../../packages/core/src/worker/index.ts';
import { RedisStreamsPubSub } from '../src/index.ts';

/**
 * COR-1720: a Slack reply-mode run whose model step and `reply_in_thread` tool
 * steps can land on different processes. Roles:
 * - `api`: starts the run, reads its stream and runs workers. With HANDOFF=1 it
 *   stops its workers while its model step is still open, so another process
 *   runs the tool steps (the deploy case). With API_RUNS_STEPS=0 it runs no
 *   steps at all, as Managed Agents' API does.
 * - `worker`: runs steps. With CRASH_AFTER_POST=1 it dies right after Slack
 *   accepts a post, before the step that posted it is saved.
 * The Slack thread is shared through Redis so every process posts to the same one.
 */
const role = process.env.ROLE!;
const prefix = process.env.KEY_PREFIX!;
const calls = Number(process.env.CALLS ?? 3);
const texts = Array.from({ length: calls }, (_, i) => `reply ${i}`);
const runsSteps = role !== 'api' || process.env.API_RUNS_STEPS !== '0';

const redis = createClient({ url: process.env.REDIS_URL });
await redis.connect();
const slackKey = `${prefix}:slack`;

type Message = { id: string; role: string; pid: number; streamed: boolean };

/** A Slack thread every process posts to; posts and deletes land in Redis. */
const chatThread = {
  async post(content: { markdown: string } | AsyncIterable<string>) {
    const id = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    const streamed = Symbol.asyncIterator in content;
    await redis.rPush(slackKey, JSON.stringify({ id, role, pid: process.pid, streamed } satisfies Message));
    let text = '';
    if (streamed) {
      for await (const chunk of content) {
        text += chunk;
        await redis.hSet(`${slackKey}:text`, id, text);
      }
    } else {
      text = content.markdown;
      await redis.hSet(`${slackKey}:text`, id, text);
    }
    console.info(`posted:${JSON.stringify({ role, pid: process.pid, text })}`);
    if (process.env.CRASH_AFTER_POST === '1') {
      console.info('crashing-after-post');
      process.exit(1);
    }
    return {
      id,
      threadId: slackKey,
      delete: async () => {
        await redis.sAdd(`${slackKey}:deleted`, id);
      },
    };
  },
};

/** Edits and deletes by message id, as Slack's API does from any process. */
const adapter = {
  async editMessage(threadId: string, id: string, { markdown }: { markdown: string }) {
    if (threadId !== slackKey) throw new Error('channel_not_found');
    await redis.hSet(`${slackKey}:text`, id, markdown);
    await redis.hIncrBy(`${slackKey}:edits`, id, 1);
    return { id, threadId, raw: {} };
  },
  async deleteMessage(threadId: string, id: string) {
    if (threadId !== slackKey) throw new Error('channel_not_found');
    await redis.sAdd(`${slackKey}:deleted`, id);
  },
};

const render = {
  platform: 'slack',
  textDisplay: 'hidden',
  // With STREAMING=0 every reply is posted whole by its tool step.
  streaming: { enabled: process.env.STREAMING !== '0' },
  adapter,
  chatThread,
} as unknown as ChatChannelRenderContext;
const resolveRender = async () => render;
// With LINK=1 the run starts a new channel thread, whose first reply ends with this link.
const link = process.env.LINK === '1' ? { link: () => 'https://example.test/session' } : undefined;

let release!: () => void;
let entered!: () => void;
const modelEntered = new Promise<void>(resolve => (entered = resolve));
const hold = role === 'api' && process.env.HANDOFF === '1' ? new Promise<void>(r => (release = r)) : undefined;

const stream = (parts: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
const finish = (finishReason: string) => ({
  type: 'finish',
  finishReason,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});

// First step: one streamed `reply_in_thread` call per text. After a tool result: an empty answer.
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'channel-reply-split',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt }: { prompt: Array<{ role: string }> }) {
    if (prompt.some(m => m.role === 'tool')) {
      return {
        stream: stream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: '<empty_message>' },
          { type: 'text-end', id: 't' },
          finish('stop'),
        ]),
      };
    }
    console.info(`model-step:${JSON.stringify({ role, pid: process.pid })}`);
    entered();
    await hold;
    return {
      stream: stream([
        { type: 'stream-start', warnings: [] },
        ...texts.flatMap(text => {
          const id = `call-${text.replace(' ', '-')}`;
          const input = JSON.stringify({ text });
          return [
            { type: 'tool-input-start', id, toolName: 'reply_in_thread' },
            { type: 'tool-input-delta', id, delta: input.slice(0, 12) },
            { type: 'tool-input-delta', id, delta: input.slice(12) },
            { type: 'tool-input-end', id },
            { type: 'tool-call', toolCallId: id, toolName: 'reply_in_thread', input },
          ];
        }),
        finish('tool-calls'),
      ]),
    };
  },
};

const storage = new LibSQLStore({ id: `reply-split-${role}`, url: process.env.STORAGE_URL! });
const agent = new Agent({
  id: 'slack-agent',
  name: 'Slack Agent',
  instructions: 'Post the replies.',
  model: model as any,
  memory: new Memory({ storage }),
  // As Factory registers it, so a process that didn't run the model step can rebuild it.
  ...(process.env.NO_AGENT_TOOL === '1'
    ? {}
    : { tools: ({ requestContext }) => createChannelReplyTool(requestContext, { resolveRender, link }) }),
  inputProcessors: [new ChannelReplyModeProcessor({ resolveRender, adapter: () => ({ replyMode: 'tool' }) })],
  outputProcessors: [
    new ChannelReplyStreamProcessor(
      resolveRender,
      () => false,
      async () => storage.getStore('memory'),
    ),
  ],
  durable: { executionEngine: 'evented' },
});

const pubsub = new RedisStreamsPubSub({
  url: process.env.REDIS_URL,
  keyPrefix: prefix,
  blockMs: 200,
  // A step a dead worker held goes to a live one within a few seconds. The orchestration
  // worker below renews in-flight steps well inside this window, so a held step stays put.
  reclaimIdleMs: 6_000,
  reclaimIntervalMs: 250,
});
let unsubscribedWorkflows!: () => void;
const workflowsUnsubscribed = new Promise<void>(r => (unsubscribedWorkflows = r));
const unsubscribe = pubsub.unsubscribe.bind(pubsub);
pubsub.unsubscribe = async (topic, cb) => {
  if (topic === 'workflows') unsubscribedWorkflows();
  return unsubscribe(topic, cb);
};

const mastra = new Mastra({
  logger: false,
  agents: { 'slack-agent': agent },
  storage,
  pubsub,
  workers: runsSteps ? [new OrchestrationWorker({ leaseRenewIntervalMs: 1_000 })] : false,
});
if (runsSteps) await mastra.startWorkers();

if (role === 'worker') {
  console.info(`worker-ready:${process.pid}`);
  setInterval(() => {}, 1000);
} else {
  const requestContext = new RequestContext();
  if (link) markNewChannelThread(requestContext);
  const output = await mastra
    .getAgent('slack-agent')
    .stream('Post the replies.', { memory: { thread: `${prefix}-thread`, resource: 'team' }, requestContext });
  const chunks: any[] = [];
  const read = (async () => {
    for await (const chunk of output.fullStream) chunks.push(chunk);
  })();
  if (hold) {
    await modelEntered;
    // The parent starts the other workers now, so they can't take the model step, then says go.
    console.info('model-entered');
    while (!(await redis.get(`${prefix}:go`))) await new Promise(r => setTimeout(r, 100));
    // Stop taking steps before the model step publishes its tool steps.
    const stopped = mastra.stopWorkers({ drainTimeout: 20_000 });
    await workflowsUnsubscribed;
    release();
    await stopped;
  }
  await read;
  const results = chunks
    .filter(c => c.type === 'tool-result' || c.type === 'tool-error')
    .map(c => ({
      toolCallId: c.payload.toolCallId,
      type: c.type,
      result: c.payload.result,
      error: String(c.payload.error ?? ''),
    }));
  console.info(`results:${JSON.stringify(results)}`);
  await redis.quit();
  process.exit(0);
}
