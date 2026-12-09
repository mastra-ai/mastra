import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { PostgresStore } from '@mastra/pg';
import { z } from 'zod';
import { RedisStreamsPubSub } from '../src/index.ts';

// One app, two processes sharing Postgres and Redis. `owner` starts a run that parks on a tool approval while
// the write recording the run as suspended is slowed down. `answerer` approves the run the moment the owner's
// reader sees the approval prompt, from a separate process that only knows what storage says.
const role = process.env.ROLE!;
const engine = process.env.ENGINE as 'plain' | 'evented';
const storageVersion = Number(process.env.STORAGE_VERSION) as 1 | 2;
const parkedFile = process.env.PARKED_FILE!;

const pay = createTool({
  id: 'pay',
  description: 'Pays',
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

// Calls `pay`, then once more after the first is paid, then answers.
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'suspend-after-persist',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt }: { prompt: Array<{ role: string }> }) {
    const paid = prompt.filter(m => m.role === 'tool').length;
    if (paid >= 2) {
      return {
        stream: stream([
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'paid' },
          { type: 'text-end', id: 't' },
          finish('stop'),
        ]),
      };
    }
    const toolCallId = paid === 0 ? 'call-1' : 'call-2';
    return {
      stream: stream([{ type: 'tool-call', toolCallId, toolName: 'pay', input: '{}' }, finish('tool-calls')]),
    };
  },
};

const create = engine === 'evented' ? createEventedAgent : createDurableAgent;
const agent = create({
  agent: new Agent({ id: 'payer', name: 'payer', instructions: 'Pay.', model: model as any, tools: { pay } }),
  storageVersion,
});

const storage = new PostgresStore({
  id: `suspend-after-persist-${role}`,
  schemaName: process.env.SCHEMA!,
  connectionString: process.env.POSTGRES!,
});
const mastra = new Mastra({
  logger: false,
  agents: { payer: agent },
  storage,
  pubsub: new RedisStreamsPubSub({ url: process.env.REDIS_URL, keyPrefix: process.env.KEY_PREFIX, blockMs: 100 }),
  workers: role === 'answerer' && engine === 'evented' ? false : undefined,
});

/** Slows down every write that records the run as suspended (v1 snapshot or run state, v2 run header). */
async function delaySuspendedWrites(delayMs: number) {
  const state = { saved: false };
  const workflows = (await storage.getStore('workflows'))! as unknown as Record<
    string,
    (args: any) => Promise<unknown>
  >;
  const isSuspended = (args: any) =>
    (args.snapshot?.status ?? args.opts?.status ?? args.header?.status) === 'suspended';
  for (const method of [
    'persistWorkflowSnapshot',
    'updateWorkflowState',
    'appendWorkflowRunEntries',
    'writeWorkflowRunCheckpoint',
    'updateWorkflowRunHeader',
  ]) {
    const write = workflows[method]!.bind(workflows);
    workflows[method] = async args => {
      if (!isSuspended(args)) return write(args);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      const result = await write(args);
      state.saved = true;
      return result;
    };
  }
  return state;
}

const memory = { thread: 'suspend-after-persist-thread', resource: 'suspend-after-persist-user' };

if (role === 'owner') {
  const writes = await delaySuspendedWrites(Number(process.env.DELAY_MS));
  if (engine === 'evented') await mastra.startWorkers();
  const out = await agent.stream('pay', { memory, closeOnSuspend: true });
  for await (const chunk of out.fullStream) {
    if (chunk.type === 'tool-call-approval') {
      const parked = { runId: out.runId, toolCallId: chunk.payload.toolCallId, savedWhenSeen: writes.saved };
      // Written whole, then moved into place: the answerer polls for the file and must not read it half-written.
      writeFileSync(`${parkedFile}.tmp`, JSON.stringify(parked));
      renameSync(`${parkedFile}.tmp`, parkedFile);
      console.info(`parked:${JSON.stringify(parked)}`);
    }
  }
  setInterval(() => {}, 1000);
} else {
  // Also follow the thread: the approval it shows must be saved too, which this process can only learn from storage.
  const workflows = (await storage.getStore('workflows'))!;
  const thread = await agent.subscribeToThread({ resourceId: memory.resource, threadId: memory.thread });
  // The answer waits for this check, so approving cannot move the run on before the status is read.
  let threadChecked!: () => void;
  const threadCheckedPromise = new Promise<void>(resolve => (threadChecked = resolve));
  void (async () => {
    for await (const part of thread.stream as AsyncIterable<{ type: string }>) {
      if (part.type !== 'tool-call-approval') continue;
      const { runs } = await workflows.listWorkflowRuns({ workflowName: 'durable-agentic-loop' });
      const statuses = await Promise.all(
        runs.map(run => workflows.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId: run.runId })),
      );
      console.info(`thread-approval:${JSON.stringify({ savedWhenSeen: statuses.includes('suspended') })}`);
      threadChecked();
    }
  })();
  console.info('ready');
  while (!existsSync(parkedFile)) await new Promise(resolve => setTimeout(resolve, 5));
  const { runId, toolCallId } = JSON.parse(readFileSync(parkedFile, 'utf8'));
  await Promise.race([threadCheckedPromise, new Promise(resolve => setTimeout(resolve, 10_000))]);
  // A plain agent resumes in this process, so its second suspension is saved here: slow that write down too.
  await delaySuspendedWrites(Number(process.env.DELAY_MS));
  const chunks: string[] = [];
  let error: string | undefined;
  // The resumed run pays, then parks on a second approval, which must also be saved before it is shown.
  let second: { toolCallId: string; savedWhenSeen: boolean } | undefined;
  const answer = async (id: string) => {
    const out = await agent.approveToolCall({ runId, toolCallId: id, memory });
    for await (const chunk of out.fullStream) {
      if (!chunk.type.endsWith('-delta')) chunks.push(chunk.type);
      if (chunk.type === 'error')
        error = String((chunk.payload as any)?.error?.message ?? (chunk.payload as any)?.error);
      if (chunk.type === 'tool-call-approval' && chunk.payload.toolCallId !== toolCallId && !second) {
        const status = await workflows.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId });
        second = { toolCallId: chunk.payload.toolCallId, savedWhenSeen: status === 'suspended' };
      }
    }
  };
  try {
    await answer(toolCallId);
    if (second) await answer(second.toolCallId);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  console.info(`answered:${JSON.stringify({ chunks, error, second })}`);
  // Give the thread follower time to report the approval it saw.
  setTimeout(() => process.exit(0), 3_000);
}
