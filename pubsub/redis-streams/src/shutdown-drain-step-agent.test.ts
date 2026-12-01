import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import type { LanguageModel } from '@mastra/core/llm';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agentThreadStreamRuntime } from '../../../packages/core/src/agent/thread-stream-runtime';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

// Short leases, so a lease the old instance stopped renewing lapses within the test.
const LEASE_TTL_MS = vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '2000';
  return 2_000;
});

type Model = Extract<LanguageModel, { specificationVersion: 'v2' }>;
type StreamPart = Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer Part> ? Part : never;

const CONNECTION_STRING =
  process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';
const ANSWER = 'Order 42 has shipped.';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

type Gates = { modelCall: Promise<void>; tool: Promise<void> };

/**
 * Asks for the `lookupOrder` tool, then answers once the last message is its result. Every model request and tool
 * execution is recorded as `<instance>:<what>`. The model request that asks for the tool waits for `gates.modelCall`,
 * the tool for `gates.tool`.
 */
function makeAgent(instance: string, storage: PostgresStore, gates: Gates, log: string[]) {
  const model: Model = {
    specificationVersion: 'v2',
    provider: 'test',
    modelId: `support-${instance}`,
    supportedUrls: {},
    async doGenerate() {
      throw new Error('stream only');
    },
    async doStream({ prompt }) {
      const answering = prompt.at(-1)?.role === 'tool';
      log.push(`${instance}:model:${answering ? 'answer' : 'tool-call'}`);
      if (!answering) await gates.modelCall;
      const parts: StreamPart[] = answering
        ? [
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: ANSWER },
            { type: 'text-end', id: 'answer' },
          ]
        : [{ type: 'tool-call', toolCallId: randomUUID(), toolName: 'lookupOrder', input: '{"orderId":"42"}' }];
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            for (const part of parts) controller.enqueue(part);
            controller.enqueue({ type: 'finish', finishReason: answering ? 'stop' : 'tool-calls', usage });
            controller.close();
          },
        }),
      };
    },
  };
  return new Agent({
    id: 'support',
    name: 'Support',
    instructions: 'Look orders up before answering.',
    model,
    durable: { executionEngine: 'evented' },
    memory: new Memory({ storage, options: { generateTitle: false } }),
    tools: {
      lookupOrder: createTool({
        id: 'lookupOrder',
        description: 'Look an order up.',
        inputSchema: z.object({ orderId: z.string() }),
        execute: async ({ orderId }) => {
          log.push(`${instance}:tool`);
          await gates.tool;
          return { orderId, status: 'shipped' };
        },
      }),
    },
  });
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

/**
 * An "old" and a "new" instance of one app, each with its own store client and pubsub connection as two processes
 * would have, sharing one Postgres schema and one Redis Streams prefix. A run of the evented agent is started on the
 * old instance, which alone consumes workflow events, and the new instance starts its workers once the run's first
 * model request is in flight.
 */
async function startDeploy() {
  const suffix = randomUUID().replaceAll('-', '');
  const schemaName = `drain_step_${suffix}`;
  const memory = { thread: `order-${suffix}`, resource: 'customer' };
  const modelCall = deferred();
  const tool = deferred();
  const gates = { modelCall: modelCall.promise, tool: tool.promise };
  const log: string[] = [];

  cleanups.push(async () => {
    const store = new PostgresStore({ id: `cleanup-${suffix}`, connectionString: CONNECTION_STRING, schemaName });
    await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await store.close();
  });
  const instance = async (name: string) => {
    const storage = new PostgresStore({ id: `${name}-${suffix}`, connectionString: CONNECTION_STRING, schemaName });
    // One at a time: concurrent first inits race on creating the schema.
    await storage.init();
    const pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: `drain-step-agent-${suffix}`, blockMs: 50 });
    const mastra = new Mastra({
      agents: { support: makeAgent(name, storage, gates, log) },
      storage,
      pubsub,
      logger: false,
    });
    cleanups.push(async () => {
      modelCall.resolve();
      tool.resolve();
      await mastra.shutdown({ drainTimeout: 0 });
    });
    return { mastra, pubsub, storage, agent: mastra.getAgent('support') };
  };
  const old = await instance('old');
  const next = await instance('new');

  await old.mastra.startWorkers();
  const output = await old.agent.stream('Where is order 42?', { memory });
  await vi.waitFor(() => expect(log).toEqual(['old:model:tool-call']), { timeout: 10_000 });
  await next.mastra.startWorkers();

  // A read the old instance issued before it stopped can still hand it one more batch, so the model request is
  // released only once its reader is closed.
  let readerClosed = false;
  const { unsubscribe } = old.pubsub;
  old.pubsub.unsubscribe = async (topic, cb) => {
    await unsubscribe.call(old.pubsub, topic, cb);
    if (topic === 'workflows') readerClosed = true;
  };
  const releaseModelCallOnceReaderClosed = async () => {
    await vi.waitFor(() => expect(readerClosed).toBe(true), { timeout: 5_000 });
    modelCall.resolve();
  };

  const workflows = (await next.storage.getStore('workflows'))!;
  const followUp = async () => {
    const accepted = await next.agent.sendMessage('And order 43?', {
      resourceId: memory.resource,
      threadId: memory.thread,
    }).accepted;
    expect(accepted).toMatchObject({ action: 'wake' });
    if (accepted.action !== 'wake') return;
    expect(accepted.runId).not.toBe(output.runId);
    await expect(accepted.output.text).resolves.toBe(ANSWER);
  };

  // The old instance's drain window ends while the new one runs the tool, so its shutdown hands the run over.
  const shutDownWhileToolRunsOnNew = async () => {
    const shutdown = old.mastra.shutdown({ drain: 'step', drainTimeout: 3_000 });
    await releaseModelCallOnceReaderClosed();
    await vi.waitFor(() => expect(log).toEqual(['old:model:tool-call', 'new:tool']), { timeout: 10_000 });
    await shutdown;
  };

  const runReleased = () =>
    vi.waitFor(
      async () =>
        expect(await workflows.getRunOwnership({ runId: output.runId })).toMatchObject({ leaseExpiresAt: null }),
      { timeout: 10_000 },
    );

  return {
    old,
    next,
    output,
    log,
    memory,
    workflows,
    releaseModelCallOnceReaderClosed,
    shutDownWhileToolRunsOnNew,
    releaseTool: tool.resolve,
    runReleased,
    followUp,
  };
}

describe("shutdown({ drain: 'step' }) during a rolling deploy of an evented agent", () => {
  // COR-1691: without it the old instance keeps taking the run's steps until its drain window ends, and the model
  // request in flight at the deadline is cut and sent again from the other instance.
  it('finishes the model request in flight once and leaves the rest of the run to the other instance', async () => {
    const { old, output, log, workflows, releaseModelCallOnceReaderClosed, releaseTool, followUp } =
      await startDeploy();
    releaseTool();
    const text = output.text;

    const shutdown = old.mastra.shutdown({ drain: 'step', drainTimeout: 20_000 });
    await releaseModelCallOnceReaderClosed();

    await expect(text).resolves.toBe(ANSWER);
    await shutdown;
    expect(log).toEqual(['old:model:tool-call', 'new:tool', 'new:model:answer']);
    // The old instance follows the run's claim until its shutdown ends; it must not renew it after the run settled.
    expect(await workflows.getRunOwnership({ runId: output.runId })).toMatchObject({ leaseExpiresAt: null });
    await followUp();
  });

  // The old instance stops renewing the thread lease of a run it handed over. The instance executing the run has to
  // keep it, or the thread looks idle while the run still executes and another run could start on it.
  it('keeps the thread for a run still executing on the other instance when the drain window ends', async () => {
    const { next, output, log, memory, workflows, shutDownWhileToolRunsOnNew, releaseTool, runReleased, followUp } =
      await startDeploy();
    void output.text.catch(() => {});
    await shutDownWhileToolRunsOnNew();

    // Renewed by the new instance more than a TTL after the old one stopped renewing.
    const stoppedAt = Date.now();
    await vi.waitFor(
      async () => {
        const record = await workflows.getRunOwnership({ runId: output.runId });
        expect(record?.leaseExpiresAt?.getTime()).toBeGreaterThan(stoppedAt + 2 * LEASE_TTL_MS);
      },
      { timeout: 4 * LEASE_TTL_MS, interval: 100 },
    );
    expect(
      await agentThreadStreamRuntime.isRunHoldingThreadLease(next.pubsub, output.runId, memory.thread, memory.resource),
    ).toBe(true);

    releaseTool();
    await runReleased();
    expect(log).toEqual(['old:model:tool-call', 'new:tool', 'new:model:answer']);
    await followUp();
  });

  // Not fixed yet (COR-1690). The old instance's thread runtime relays a run's output and its end to the thread topic; on
  // shutdown it hands a run executing elsewhere back without announcing anything (`executesElsewhere` in
  // `AgentThreadStreamRuntime.shutdown`), and the instance executing it publishes nothing there. A watcher on the
  // thread sees no more output, then fails the run with `AgentThreadLeaseLostError` once the lease is released, and
  // blocks new messages on the thread until then.
  it.fails('shows a thread watcher the end of a run that finished on the other instance', async () => {
    const { next, output, memory, shutDownWhileToolRunsOnNew, releaseTool, runReleased } = await startDeploy();
    void output.text.catch(() => {});
    const watcher = await next.agent.subscribeToThread({ resourceId: memory.resource, threadId: memory.thread });
    cleanups.push(async () => watcher.unsubscribe());
    const seen: Array<{ type: string; payload?: any }> = [];
    void (async () => {
      for await (const chunk of watcher.stream) seen.push(chunk as (typeof seen)[number]);
    })();

    await shutDownWhileToolRunsOnNew();
    releaseTool();
    await runReleased();

    await vi.waitFor(() => expect(seen.some(chunk => chunk.type === 'finish' || chunk.type === 'error')).toBe(true), {
      timeout: 4 * LEASE_TTL_MS,
    });
    expect(seen.filter(chunk => chunk.type === 'error').map(chunk => chunk.payload?.error?.name)).toEqual([]);
    expect(seen.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload?.text)).toEqual([ANSWER]);
  });
});
