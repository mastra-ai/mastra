import { existsSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { z } from 'zod';
import { RedisStreamsPubSub } from '../src/index.ts';

// One server of a deployment with `threadCoordination: 'storage'`, sharing Postgres and Redis with the others. Its
// thread lease is unavailable: every lease call for a thread rejects and is reported, so a server that used it fails
// the test. `ROLE` picks what the server does; `first` holds the conversation in a tool until `RELEASE` exists.
const role = process.env.ROLE!;
const engine = process.env.ENGINE ?? 'durable';
const memoryTarget = { thread: process.env.THREAD!, resource: process.env.RESOURCE! };

const threadLeaseCalls: string[] = [];
class ThreadLeaseRejectingPubSub extends RedisStreamsPubSub {
  #use(method: string, key: string) {
    // A thread's lease key names its resource and thread; a claimed owner's carries a prefix of its own.
    if (!key.includes('\u0000') || key.startsWith('thread-claim:')) return;
    threadLeaseCalls.push(method);
    throw new Error(`The thread lease is unavailable (${method})`);
  }
  override async acquireLease(key: string, owner: string, ttlMs: number) {
    this.#use('acquireLease', key);
    return super.acquireLease(key, owner, ttlMs);
  }
  override async getLeaseOwner(key: string) {
    this.#use('getLeaseOwner', key);
    return super.getLeaseOwner(key);
  }
  override async releaseLease(key: string, owner: string) {
    this.#use('releaseLease', key);
    return super.releaseLease(key, owner);
  }
  override async renewLease(key: string, owner: string, ttlMs: number) {
    this.#use('renewLease', key);
    return super.renewLease(key, owner, ttlMs);
  }
  override async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    this.#use('transferLease', key);
    return super.transferLease(key, fromOwner, toOwner, ttlMs);
  }
}

const hold = createTool({
  id: 'hold',
  description: 'Holds the order lookup until the test releases it.',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    console.info('held');
    const signal = context?.abortSignal;
    while (!existsSync(process.env.RELEASE!)) {
      if (signal?.aborted) throw new Error('aborted');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { status: 'shipped' };
  },
});

const pay = createTool({
  id: 'pay',
  description: 'Pays.',
  inputSchema: z.object({}),
  requireApproval: true,
  execute: async () => ({ paid: true }),
});

const stream = (chunks: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of [{ type: 'stream-start', warnings: [] }, ...chunks]) controller.enqueue(chunk);
      controller.close();
    },
  });
const finish = (finishReason: string) => ({
  type: 'finish',
  finishReason,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});
const text = (value: string) =>
  stream([
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: value },
    { type: 'text-end', id: 't' },
    finish('stop'),
  ]);
const toolCall = (toolName: string) =>
  stream([{ type: 'tool-call', toolCallId: `call-${toolName}`, toolName, input: '{}' }, finish('tool-calls')]);

type Prompt = Array<{ role: string; content: unknown }>;
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'thread-admission',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt }: { prompt: Prompt }) {
    const all = JSON.stringify(prompt);
    const users = prompt.filter(message => message.role === 'user');
    const answered = prompt.some(message => message.role === 'tool');
    if (users.some(message => JSON.stringify(message.content).includes('second:'))) {
      return { stream: text(`saw-first:${all.includes('first done')}`) };
    }
    if (all.includes('pay') && !answered) return { stream: toolCall('pay') };
    if (all.includes('pay')) return { stream: text('paid') };
    if (!answered) return { stream: toolCall('hold') };
    return { stream: text(`first done${all.includes('also:') ? ' with also' : ''}`) };
  },
};

const base = new Agent({
  id: 'support',
  name: 'support',
  instructions: 'Help the customer.',
  model: model as any,
  tools: { hold, pay },
  memory: new Memory({ options: { lastMessages: 20, generateTitle: false } }),
});
const agent = engine === 'evented' ? createEventedAgent({ agent: base }) : createDurableAgent({ agent: base });

const storage = new PostgresStore({
  id: `thread-admission-${role}`,
  connectionString: process.env.POSTGRES_URL!,
  schemaName: process.env.SCHEMA!,
});
const mastra = new Mastra({
  logger: false,
  agents: { support: agent },
  storage,
  pubsub: new ThreadLeaseRejectingPubSub({ url: process.env.REDIS_URL, keyPrefix: process.env.KEY_PREFIX }),
  threadCoordination: 'storage',
  // The fixture's own role recovers runs; `auto` here only turns on the checkpoints recovery reads.
  ...(process.env.RECOVERY === 'auto' ? { recovery: { durableAgents: 'auto' as const } } : {}),
});
// The fixture runs `@mastra/core` from its build. A build that predates `threadCoordination` ignores it, and every
// later assertion would fail for that reason alone, so say so.
if (!(agent as unknown as { __admitsThreads?: () => boolean }).__admitsThreads?.()) {
  console.info('error:{"id":"STALE_BUILD","message":"@mastra/core build predates threadCoordination; rebuild it"}');
  process.exit(1);
}
await mastra.startWorkers();

const report = (label: string, value: unknown) => console.info(`${label}:${JSON.stringify(value)}`);
async function drain(output: { fullStream: AsyncIterable<any> }) {
  let reply = '';
  const types: string[] = [];
  for await (const chunk of output.fullStream) {
    if (chunk.type === 'text-delta') reply += chunk.payload.text;
    else types.push(chunk.type);
    if (chunk.type === 'tool-call-approval') break;
  }
  return { reply, types };
}
const options = { memory: memoryTarget, maxSteps: 3 };

try {
  if (role === 'first') {
    const out = await agent.stream('first: where is my order?', options);
    report('first-run', out.runId);
    report('first-done', await drain(out));
  } else if (role === 'second') {
    const out = await agent.stream('second: thanks!', options);
    report('second-started', Date.now());
    report('second-done', await drain(out));
  } else if (role === 'message') {
    const sent = agent.sendMessage('also: and order B-2?', {
      resourceId: memoryTarget.resource,
      threadId: memoryTarget.thread,
    });
    report('message-accepted', await sent.accepted);
  } else if (role === 'abort') {
    report(
      'abort-requested',
      await (agent as any).__abortThreadStreamAcrossProcesses({
        resourceId: memoryTarget.resource,
        threadId: memoryTarget.thread,
      }),
    );
  } else if (role === 'contend') {
    // Follows the thread, starts a turn that waits for the reply on another server, then sends a message and a stop
    // through this server: both are for that reply, never for the waiting turn.
    const target = { resourceId: memoryTarget.resource, threadId: memoryTarget.thread };
    const subscription = await agent.subscribeToThread(target);
    const waiting = agent.stream('second: thanks!', options);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    report('message-accepted', await agent.sendMessage('also: and order B-2?', target).accepted);
    report('abort-requested', await (agent as any).__abortThreadStreamAcrossProcesses(target));
    const out = await waiting;
    report('second-done', await drain(out));
    subscription.unsubscribe();
  } else if (role === 'park') {
    const out = await agent.stream('pay the invoice', options);
    const parked = await drain(out);
    report('parked', { runId: out.runId, types: parked.types });
  } else if (role === 'recover') {
    // Another server boots after the one holding the conversation died, recovers its reply, then answers.
    report('recovered', await mastra.recoverAllDurableAgents());
    const out = await agent.stream('second: thanks!', options);
    report('second-done', await drain(out));
  } else if (role === 'approve') {
    const out = await agent.approveToolCall({
      runId: process.env.RUN_ID!,
      toolCallId: 'call-pay',
      memory: memoryTarget,
    });
    report('approved', await drain(out));
  }
} catch (error) {
  report('error', { id: (error as { id?: string }).id, message: (error as Error).message });
}
report('thread-lease-calls', threadLeaseCalls);
if (process.env.STAY !== '1') {
  await mastra.shutdown().catch(() => {});
  process.exit(0);
}
setInterval(() => {}, 1000);
