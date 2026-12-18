import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { connectionString } from './test-utils';
import { PostgresStore } from './index';

/**
 * A durable agent on Postgres memory is admitted to its thread by the store (`tryAdmitSignalRun`) instead of taking
 * the thread lease. These cases cover a caller's abort signal around that admission. Each "server" is its own Mastra
 * instance, with its own store client and in-process pubsub, sharing one Postgres schema.
 */

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const textChunks = (text: string): Array<Record<string, unknown>> => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage },
];

type World = {
  schemaName: string;
  modelCalls: string[];
  /** Model calls whose last user message contains the key wait for this promise. */
  holds: Map<string, Promise<void>>;
};

function makeModel(world: World) {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: { prompt: Array<{ role: string; content: unknown }> }) => {
      const users = prompt.filter(m => m.role === 'user');
      const last = JSON.stringify(users[users.length - 1]?.content ?? '');
      const answeredPay = prompt.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('"pay"'));
      world.modelCalls.push(last);
      for (const [key, hold] of world.holds) if (last.includes(key)) await hold;
      const chunks: Array<Record<string, unknown>> =
        last.includes('pay the invoice') && !answeredPay
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : textChunks(answeredPay ? 'paid' : 'ok');
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: simulateReadableStream({ chunks }),
      };
    },
  } as never);
}

const servers: { mastra: Mastra; storage: PostgresStore }[] = [];
afterEach(async () => {
  for (const { mastra, storage } of servers.splice(0)) {
    await mastra.shutdown?.().catch(() => {});
    await storage.close?.();
  }
});

/** One server of a deployment: its own Mastra, store client and pubsub, on the shared schema. */
async function startServer(world: World, executed: { pay: number }) {
  const storage = new PostgresStore({
    id: `admission-${randomUUID()}`,
    connectionString,
    schemaName: world.schemaName,
  });
  await storage.init();
  const pay = createTool({
    id: 'pay',
    description: 'Pays the invoice.',
    inputSchema: z.object({}),
    requireApproval: true,
    execute: async () => {
      executed.pay++;
      return { paid: true };
    },
  });
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model: makeModel(world),
    tools: { pay },
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    durable: { executionEngine: 'default' },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage });
  servers.push({ mastra, storage });
  const memoryStore = (await storage.getStore('memory'))!;
  return { agent: mastra.getAgent('support'), memoryStore };
}

function newWorld(): World {
  return { schemaName: `adm_${randomUUID().slice(0, 8)}`, modelCalls: [], holds: new Map() };
}

async function drain(output: { fullStream: AsyncIterable<any> }, untilApproval = false) {
  const types: string[] = [];
  let text = '';
  for await (const chunk of output.fullStream) {
    types.push(chunk.type);
    if (chunk.type === 'text-delta') text += chunk.payload.text;
    if (untilApproval && chunk.type === 'tool-call-approval') break;
  }
  return { types, text };
}

async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await new Promise(r => setTimeout(r, 25));
  return check();
}

describe('thread admission and the caller abort signal (Postgres)', () => {
  it('a message sent with an already aborted signal on a free thread starts and aborts as a run, and the thread stays usable', async () => {
    const world = newWorld();
    const executed = { pay: 0 };
    const memory = { thread: randomUUID(), resource: randomUUID() };
    const first = await startServer(world, executed);
    const second = await startServer(world, executed);

    const controller = new AbortController();
    controller.abort(new Error('caller gave up'));
    // Without admission the call returns a stream that ends aborted; admission must not turn it into a rejection.
    const aborted = await first.agent.stream('hello', { memory, abortSignal: controller.signal });
    const { types } = await drain(aborted);
    expect(types).toContain('abort');
    expect(world.modelCalls).toHaveLength(0);

    // The aborted run gave the thread back: another server's next message is answered.
    const next = await second.agent.stream('are you there', { memory });
    expect((await drain(next)).text).toBe('ok');
  }, 60_000);

  it('a cancelled message does not displace an approval parked on the thread, and the approval still pays', async () => {
    const world = newWorld();
    const executed = { pay: 0 };
    const memory = { thread: randomUUID(), resource: randomUUID() };
    const first = await startServer(world, executed);
    const second = await startServer(world, executed);

    const parked = await first.agent.stream('pay the invoice', { memory, maxSteps: 4 });
    expect((await drain(parked, true)).types).toContain('tool-call-approval');
    expect(await first.memoryStore.getSignalRun({ threadId: memory.thread })).toBe(parked.runId);

    // A parked approval of the same agent is displaceable by a live contender, so only the abort keeps it here.
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    controller.abort(reason);
    await expect(second.agent.stream('never mind', { memory, abortSignal: controller.signal })).rejects.toBe(reason);
    expect(await first.memoryStore.getSignalRun({ threadId: memory.thread })).toBe(parked.runId);

    const approved = await first.agent.approveToolCall({ runId: parked.runId!, toolCallId: 'call-pay', memory });
    expect((await drain(approved)).text).toBe('paid');
    expect(executed.pay).toBe(1);
    expect(world.modelCalls.some(call => call.includes('never mind'))).toBe(false);
  }, 60_000);

  it('a message waiting for another server’s live run gives up when aborted, and the live run finishes', async () => {
    const world = newWorld();
    const executed = { pay: 0 };
    const memory = { thread: randomUUID(), resource: randomUUID() };
    const first = await startServer(world, executed);
    const second = await startServer(world, executed);

    let release!: () => void;
    world.holds.set('long question', new Promise<void>(resolve => (release = resolve)));
    const live = await first.agent.stream('long question', { memory });
    const liveDone = drain(live);
    expect(await until(() => world.modelCalls.length === 1)).toBe(true);

    // Observed only, to know the waiting message was refused at least once before it is aborted.
    const admit = vi.spyOn(second.memoryStore, 'tryAdmitSignalRun');
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const waiting = second.agent.stream('short question', { memory, abortSignal: controller.signal });
    const settled = waiting.then(
      () => 'resolved',
      error => error,
    );
    expect(await until(async () => (await admit.mock.results[0]?.value)?.acquired === false)).toBe(true);
    controller.abort(reason);
    expect(await settled).toBe(reason);

    release();
    expect((await liveDone).text).toBe('ok');
    expect(world.modelCalls.some(call => call.includes('short question'))).toBe(false);
  }, 60_000);
});
