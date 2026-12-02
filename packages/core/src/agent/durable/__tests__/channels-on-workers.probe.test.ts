/**
 * PROBE (not for merge): how channels behave when a channel-backed run is started on an
 * instance without workers (the API) and its steps run on a sibling with workers (a worker
 * process). Same pubsub, same storage, steps forced onto the worker.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createEventedAgent } from '../create-evented-agent';

const PLATFORM = 'demo';
const THREAD_ID = 'channel-thread';
const RESOURCE_ID = 'user';
const EXTERNAL_THREAD_ID = `${PLATFORM}:C0001:1700000000.000100`;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function mockAdapter(label: string, log: string[]) {
  let n = 0;
  const postMessage = vi.fn(async (_thread: string, message: any) => {
    const id = `${label}-msg-${++n}`;
    log.push(`${label} post ${id}: ${JSON.stringify(message?.markdown ?? message?.raw ?? message).slice(0, 60)}`);
    return { id, threadId: _thread, raw: {} };
  });
  const editMessage = vi.fn(async (_thread: string, id: string, message: any) => {
    log.push(`${label} edit ${id}: ${JSON.stringify(message?.markdown ?? message?.raw ?? message).slice(0, 60)}`);
    return { id, threadId: _thread, raw: {} };
  });
  const adapter = {
    name: PLATFORM,
    postMessage,
    editMessage,
    deleteMessage: async () => {},
    addReaction: async () => {},
    removeReaction: async () => {},
    handleWebhook: async () => new Response('ok'),
    initialize: async () => {},
    fetchMessages: async () => [],
    encodeThreadId: (...parts: string[]) => parts.join(':'),
    decodeThreadId: (id: string) => id.split(':'),
    channelIdFromThreadId: (id: string) => id.split(':').slice(0, 2).join(':'),
    renderFormatted: (t: string) => t,
    fetchThread: async () => null,
    startTyping: async () => {},
    parseMessage: (raw: unknown) => raw,
    userName: 'Bot',
  } as any;
  return { adapter, postMessage, editMessage };
}

/** Calls `getAnswer` first, answers once the tool result is in the prompt: two LLM steps. */
function model() {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => ({
      stream: convertArrayToReadableStream<any>(
        prompt.some(m => m.role === 'tool')
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'FINAL ANSWER' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't0' },
              { type: 'text-delta', id: 't0', delta: 'Looking it up. ' },
              { type: 'text-end', id: 't0' },
              { type: 'tool-call', toolCallId: 'c1', toolName: 'getAnswer', input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ],
      ),
    }),
  });
}

type Shared = {
  pubsub: EventEmitterPubSub;
  storage: InMemoryStore;
  cache: InMemoryServerCache;
  log: string[];
  instances: Mastra[];
};

function instance(label: string, shared: Shared, opts: { workers?: false; channels: boolean; streaming: boolean }) {
  const { adapter, postMessage, editMessage } = mockAdapter(label, shared.log);
  const agent = new Agent({
    id: 'agent',
    name: 'agent',
    instructions: 'Answer.',
    model: model() as any,
    memory: new MockMemory({ storage: shared.storage }),
    tools: {
      getAnswer: createTool({
        id: 'getAnswer',
        description: 'Looks it up.',
        inputSchema: z.object({}),
        execute: async () => {
          shared.log.push(`${label} ran tool`);
          return 'tool-result';
        },
      }),
    },
    inputProcessors: [
      {
        id: 'where',
        processInputStep: ({ tools }: any) => {
          shared.log.push(`${label} llm step; tools=[${Object.keys(tools ?? {}).join(',')}]`);
          return undefined;
        },
      },
    ],
    ...(opts.channels && { channels: { adapters: { [PLATFORM]: { adapter, streaming: opts.streaming } } } }),
  });
  const durable = createEventedAgent({ agent, pubsub: shared.pubsub });
  const mastra = new Mastra({
    agents: { agent: durable },
    storage: shared.storage,
    pubsub: shared.pubsub,
    cache: shared.cache,
    logger: false,
    ...(opts.workers === false ? { workers: false as const } : {}),
  });
  shared.instances.push(mastra);
  return { agent, durable, mastra, postMessage, editMessage };
}

async function untilChatReady(agent: Agent) {
  const channels = agent.getChannels() as unknown as { chat?: unknown } | null;
  if (!channels) return;
  await vi.waitFor(() => expect(channels.chat).toBeTruthy(), { timeout: 5_000 });
}

async function setup() {
  // One cache, like a deployment on a shared Redis: every instance numbers run-log frames from one counter.
  const shared: Shared = {
    pubsub: new EventEmitterPubSub(),
    storage: new InMemoryStore(),
    cache: new InMemoryServerCache(),
    log: [],
    instances: [],
  };
  const publish = shared.pubsub.publish.bind(shared.pubsub);
  shared.pubsub.publish = async (topic: string, event: any) => {
    if (process.env.PROBE_TOPICS && !topic.startsWith('workflow')) {
      const d = event?.data;
      shared.log.push(
        `pub ${topic.slice(0, 40)} ${event?.type}${d?.type ? `/${d.type}` : ''}${d?.payload?.text ? ` ${JSON.stringify(d.payload.text)}` : ''}${d?.metadata?.outputProcessed ? ' [processed]' : ''} gen=${event?.generation} idx=${event?.index}`,
      );
    }
    return publish(topic, event);
  };
  onTestFinished(async () => {
    for (const m of shared.instances) await m.shutdown();
  });
  const memory = await shared.storage.getStore('memory');
  await memory!.saveThread({
    thread: {
      id: THREAD_ID,
      resourceId: RESOURCE_ID,
      title: 't',
      metadata: {
        channel_platform: PLATFORM,
        channel_externalThreadId: EXTERNAL_THREAD_ID,
        channel_externalChannelId: 'C0001',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
  return shared;
}

async function run(api: ReturnType<typeof instance>, shared: Shared) {
  const out = await api.durable.stream('hi', { memory: { thread: THREAD_ID, resource: RESOURCE_ID }, maxSteps: 5 });
  let text = '';
  for await (const c of out.fullStream as AsyncIterable<any>) {
    if (c.type === 'text-delta') text += c.payload.text;
    if (c.type === 'error') shared.log.push(`stream error: ${c.payload?.error?.message ?? c.payload?.error}`);
  }
  // let any render drivers flush
  await new Promise(r => setTimeout(r, 300));
  shared.log.push(`client saw: ${JSON.stringify(text)}`);
}

describe.each([false, true])('channels on workers (streaming=%s)', streaming => {
  it('A: API has channels, worker does not', async () => {
    const shared = await setup();
    const api = instance('api', shared, { workers: false, channels: true, streaming });
    const worker = instance('worker', shared, { channels: false, streaming });
    await untilChatReady(api.agent);
    await worker.mastra.startWorkers();
    await run(api, shared);
    console.log(`\n--- A streaming=${streaming} ---\n${shared.log.join('\n')}`);
  }, 30_000);

  it('B: API and worker both have channels', async () => {
    const shared = await setup();
    const api = instance('api', shared, { workers: false, channels: true, streaming });
    const worker = instance('worker', shared, { channels: true, streaming });
    await untilChatReady(api.agent);
    await untilChatReady(worker.agent);
    await worker.mastra.startWorkers();
    await run(api, shared);
    console.log(`\n--- B streaming=${streaming} ---\n${shared.log.join('\n')}`);
  }, 30_000);

  it('C: two workers with channels split the run', async () => {
    const shared = await setup();
    const api = instance('api', shared, { workers: false, channels: true, streaming });
    const w1 = instance('w1', shared, { channels: true, streaming });
    const w2 = instance('w2', shared, { channels: true, streaming });
    await untilChatReady(api.agent);
    await untilChatReady(w1.agent);
    await untilChatReady(w2.agent);
    await w1.mastra.startWorkers();
    await w2.mastra.startWorkers();
    await run(api, shared);
    console.log(`\n--- C streaming=${streaming} ---\n${shared.log.join('\n')}`);
  }, 30_000);

  it('D: two workers without channels split the run', async () => {
    const shared = await setup();
    const api = instance('api', shared, { workers: false, channels: false, streaming });
    const w1 = instance('w1', shared, { channels: false, streaming });
    const w2 = instance('w2', shared, { channels: false, streaming });
    await w1.mastra.startWorkers();
    await w2.mastra.startWorkers();
    await run(api, shared);
    console.log(`\n--- D streaming=${streaming} ---\n${shared.log.join('\n')}`);
  }, 30_000);
});
