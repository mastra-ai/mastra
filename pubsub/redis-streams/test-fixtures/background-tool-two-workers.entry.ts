/**
 * One process of a multi-worker evented deploy for a background tool (COR-1647).
 * Mirrors workflow-chaos's `agent-background-tool` soak: an agent with memory
 * calls `research`, a slow background tool; the model answers "dispatched"
 * before the task ends, and the task's completion notice starts one more turn
 * that answers "finished".
 *
 * ROLE=worker only runs workers. ROLE=api runs no workers and starts RUNS runs
 * one after another, printing one `result:` line per run with the stream's
 * frames, a replay of them, and the settled thread. ROLE=single does the same
 * with its own workers: the single-process reference.
 *
 * The model answers like the soak's strict aimock fixtures: a request none of
 * them match is printed as `model-unmatched:` and fails.
 */
import { Agent } from '@mastra/core/agent';
import { createEventedAgent } from '@mastra/core/agent/durable';
import { ConsoleLogger } from '@mastra/core/logger';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { createClient } from 'redis';
import { z } from 'zod';

import { nodeRedisPreset, RedisServerCache } from '../../../stores/redis/src/cache';
import { RedisStreamsPubSub } from '../src/index';

const { ROLE, NODE_ID = ROLE ?? 'node', REDIS_URL, KEY_PREFIX, STORAGE_URL } = process.env;
const RUNS = Number(process.env.RUNS ?? 1);
const TOOL_MS = Number(process.env.TOOL_MS ?? 3000);
// Delay before each model response, standing in for a real provider's latency.
const MODEL_MS = Number(process.env.MODEL_MS ?? 0);
const MARKER = '[bg-two-workers]';
const COMPLETED = 'for tool call call_research (research) has completed';

const log = (tag: string, value: unknown) =>
  console.info(`${tag}:${JSON.stringify({ node: NODE_ID, ...(value as object) })}`);

const research = createTool({
  id: 'research',
  description: 'Research in the background for the given number of milliseconds.',
  inputSchema: z.object({ ms: z.number() }),
  background: { enabled: true },
  execute: async ({ ms }, ctx) => {
    log('tool-ran', { isBackgroundTask: ctx?.agent?.isBackgroundTask === true, threadId: ctx?.agent?.threadId });
    await new Promise(r => setTimeout(r, ms));
    return { waitedMs: ms };
  },
});

type PromptMessage = { role: string; content: any };
const textOf = (m: PromptMessage) =>
  typeof m.content === 'string'
    ? m.content
    : (m.content as any[])
        .filter(p => p.type === 'text')
        .map(p => p.text)
        .join('');

const stream = (chunks: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of [{ type: 'stream-start', warnings: [] }, ...chunks]) controller.enqueue(chunk);
      controller.close();
    },
  });
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const answer = (text: string) =>
  stream([
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: 'stop', usage },
  ]);

// The soak's fixtures, matched like aimock: on the last user message's text,
// and for the tool round on whether the current turn holds a tool result.
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'bg-two-workers',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt }: { prompt: PromptMessage[] }) {
    if (MODEL_MS) await new Promise(r => setTimeout(r, MODEL_MS));
    const lastUserIndex = prompt.findLastIndex(m => m.role === 'user');
    const lastUser = lastUserIndex >= 0 ? textOf(prompt[lastUserIndex]!) : '';
    const turnHasToolResult = prompt.slice(lastUserIndex + 1).some(m => m.role === 'tool');
    const last = prompt.at(-1)!;
    const lastIsResearchResult =
      last.role === 'tool' && (last.content as any[]).some(p => p.toolCallId === 'call_research');

    let kind: string | undefined;
    if (lastUser.includes(COMPLETED)) kind = 'finished';
    else if (lastUser.includes(MARKER) && !turnHasToolResult) kind = 'call';
    else if (lastUser.includes(MARKER) && lastIsResearchResult) kind = 'dispatched';

    if (!kind) {
      log('model-unmatched', {
        lastUser: lastUser.slice(0, 200),
        roles: prompt.map(m => m.role),
        tail: prompt.slice(-3).map(m => ({ role: m.role, content: JSON.stringify(m.content).slice(0, 300) })),
      });
      throw new Error('Strict mode: no fixture matched');
    }
    if (kind === 'call') {
      return {
        stream: stream([
          {
            type: 'tool-call',
            toolCallId: 'call_research',
            toolName: 'research',
            input: JSON.stringify({ ms: TOOL_MS }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage },
        ]),
      };
    }
    return { stream: answer(`bg-two-workers done: research ${kind}`) };
  },
};

const cacheClient = createClient({ url: REDIS_URL });
await cacheClient.connect();
const cache = new RedisServerCache(
  { client: cacheClient as any },
  { ...nodeRedisPreset, keyPrefix: `${KEY_PREFIX}:cache` },
);

const base = new Agent({
  id: 'researcher',
  name: 'researcher',
  instructions: 'Call the research tool once, then reply.',
  model: model as any,
  tools: { research },
  memory: new Memory({ options: { lastMessages: 20 } }),
  backgroundTasks: { tools: { research: true } },
});

const mastra = new Mastra({
  workers: ROLE === 'api' ? false : undefined,
  logger: process.env.LOG_LEVEL ? new ConsoleLogger({ name: NODE_ID, level: process.env.LOG_LEVEL as any }) : false,
  // Wrapped as the soak does.
  agents: { researcher: createEventedAgent({ agent: base }) },
  storage: new LibSQLStore({ id: 'bg-two-workers', url: STORAGE_URL! }),
  pubsub: new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: KEY_PREFIX }),
  cache,
  backgroundTasks: { enabled: true },
});

if (ROLE !== 'api') await mastra.startWorkers();
console.info('ready');

if (ROLE === 'worker') {
  setInterval(() => {}, 1000);
} else {
  const agent = mastra.getAgentById('researcher');
  const memoryStore = await mastra.getStorage()!.getStore('memory');
  const tasksStore = await mastra.getStorage()!.getStore('backgroundTasks');
  // Keep the content a reader sees, not just the frame type, so live and replay must agree on it too.
  const frame = (chunk: any) => {
    const p = chunk.payload ?? {};
    if (chunk.type === 'text-delta') return `text-delta:${p.text}`;
    if (chunk.type === 'tool-call') return `tool-call:${p.toolName}:${JSON.stringify(p.args)}`;
    if (chunk.type === 'tool-result') return `tool-result:${p.toolName}:${JSON.stringify(p.result)}`;
    if (chunk.type === 'tool-error') return `tool-error:${p.toolName}:${JSON.stringify(p.error)}`;
    return chunk.type;
  };
  const drain = async (fullStream: AsyncIterable<any>) => {
    const frames: string[] = [];
    const ended = await Promise.race([
      (async () => {
        for await (const chunk of fullStream) frames.push(frame(chunk));
        return 'ended';
      })(),
      new Promise(r => setTimeout(() => r('timeout'), 30_000)),
    ]);
    return { frames, ended };
  };

  for (let i = 0; i < RUNS; i++) {
    const threadId = `${KEY_PREFIX}-thread-${i}`;
    const out = await agent.stream(`${MARKER} run ${i}`, { memory: { thread: threadId, resource: 'bg-two-workers' } });
    const live = await drain(out.fullStream);

    // The settled answer reaches the thread either in this run or in the turn the completion notice starts.
    let texts: string[] = [];
    let toolResults: unknown[] = [];
    for (let attempt = 0; attempt < 75; attempt++) {
      const { messages } = await memoryStore!.listMessages({ threadId, perPage: false });
      toolResults = messages.flatMap(m =>
        (m.content.parts ?? [])
          .filter((p: any) => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === 'call_research')
          .map((p: any) => p.toolInvocation.result),
      );
      texts = messages
        .filter(m => m.role === 'assistant')
        .map(m =>
          (m.content.parts ?? [])
            .filter((p: any) => p.type === 'text')
            .map((p: any) => p.text)
            .join(''),
        )
        .filter(Boolean);
      if (texts.at(-1)?.includes('finished')) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const tasks = (await tasksStore!.listTasks({ runId: out.runId })).tasks.map(t => t.status);
    const replay = await drain((await (agent as any).observe(out.runId)).fullStream);
    log('result', { i, runId: out.runId, live, replay, texts, toolResults, tasks });
  }
  console.info('runs-done');
  setInterval(() => {}, 1000);
}
