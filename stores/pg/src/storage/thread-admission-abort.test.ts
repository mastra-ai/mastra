import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { InMemoryServerCache } from '@mastra/core/cache';
import type { MastraServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { PubSub } from '@mastra/core/events';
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
  /** Every model request's whole prompt, in order. */
  prompts: string[];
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
      world.prompts.push(JSON.stringify(prompt));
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

/** One server of a deployment: its own Mastra, store client and pubsub (unless `bus` is shared), on the shared schema. */
async function startServer(
  world: World,
  executed: { pay: number },
  bus?: { pubsub: PubSub; cache: MastraServerCache },
) {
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
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage, ...bus });
  servers.push({ mastra, storage });
  const memoryStore = (await storage.getStore('memory'))!;
  return { agent: mastra.getAgent('support'), memoryStore };
}

function newWorld(): World {
  return { schemaName: `adm_${randomUUID().slice(0, 8)}`, modelCalls: [], prompts: [], holds: new Map() };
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

  it('a message from another server while an approval is parked starts a turn, and the approval still pays', async () => {
    const world = newWorld();
    const executed = { pay: 0 };
    const memory = { thread: randomUUID(), resource: randomUUID() };
    const first = await startServer(world, executed);
    const second = await startServer(world, executed);

    const parked = await first.agent.stream('pay the invoice', { memory, maxSteps: 4 });
    expect((await drain(parked, true)).types).toContain('tool-call-approval');

    // The same agent's parked run doesn't keep the thread from a new message: it starts a turn of its own.
    const sent = second.agent.sendSignal(
      { type: 'user-message', contents: 'are you there' },
      { resourceId: memory.resource, threadId: memory.thread, ifIdle: { behavior: 'wake' } },
    );
    const accepted = await sent.accepted;
    expect(accepted.action).toBe('wake');
    expect((await drain((accepted as { output: { fullStream: AsyncIterable<any> } }).output)).text).toBe('ok');
    expect(executed.pay).toBe(0);

    const approved = await first.agent.approveToolCall({ runId: parked.runId!, toolCallId: 'call-pay', memory });
    expect((await drain(approved)).text).toBe('paid');
    expect(executed.pay).toBe(1);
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

/**
 * Postgres names the run that holds a thread to every server, but an event reaches that run only over a bus the two
 * servers share. Two servers on separate in-process buses here stand for two processes with no shared pubsub. A run
 * Postgres admits keeps its signals there, so a message reaches it as a stored row whatever the bus does; a stop
 * request still needs the bus.
 */
describe('reaching the run Postgres names as the thread holder (Postgres)', () => {
  const note = { type: 'user-message' as const, contents: 'also add a note' };

  /** `first` runs a turn held in its model call until `release`. */
  async function liveTurn(world: World, first: Awaited<ReturnType<typeof startServer>>) {
    const memory = { thread: randomUUID(), resource: randomUUID() };
    let release!: () => void;
    world.holds.set('long question', new Promise<void>(resolve => (release = resolve)));
    const live = await first.agent.stream('long question', { memory });
    const done = drain(live);
    expect(await until(() => world.modelCalls.length === 1)).toBe(true);
    expect(await first.memoryStore.getSignalRun({ threadId: memory.thread })).toBe(live.runId);
    return {
      memory,
      target: { resourceId: memory.resource, threadId: memory.thread },
      runId: live.runId!,
      release,
      done,
    };
  }

  it('a message to a run on a server this one shares no bus with reaches that run once', async () => {
    const world = newWorld();
    const first = await startServer(world, { pay: 0 });
    const second = await startServer(world, { pay: 0 });
    const turn = await liveTurn(world, first);

    // No event reaches the run: the row stored for it does, at the run's next model request.
    const sent = second.agent.sendSignal(note, { ...turn.target, ifIdle: { behavior: 'wake' } });
    expect(await sent.accepted).toMatchObject({ action: 'deliver', runId: turn.runId });
    expect(world.modelCalls.some(call => call.includes('also add a note'))).toBe(false);

    turn.release();
    // The run answers its question, then the message in a step of its own.
    expect((await turn.done).text).toBe('okok');
    expect(world.modelCalls.filter(call => call.includes('also add a note'))).toHaveLength(1);
    expect(await second.memoryStore.listPendingSignals({ threadId: turn.memory.thread })).toEqual([]);
    // The sending server's next turn reads it from history, once.
    expect((await drain(await second.agent.stream('next question', { memory: turn.memory }))).text).toBe('ok');
    expect(world.prompts.at(-1)!.split('also add a note')).toHaveLength(2);
  }, 60_000);

  it('stopping a run on a server this one shares no bus with reports that nothing was stopped', async () => {
    const world = newWorld();
    const first = await startServer(world, { pay: 0 });
    const second = await startServer(world, { pay: 0 });
    const turn = await liveTurn(world, first);

    expect(await second.agent.__abortThreadStreamAcrossProcesses(turn.target)).toBe(false);

    turn.release();
    const { types, text } = await turn.done;
    expect(types).not.toContain('abort');
    expect(text).toBe('ok');
  }, 60_000);

  it('a message whose event to the run fails to publish still reaches the run once', async () => {
    const world = newWorld();
    const bus = { pubsub: new EventEmitterPubSub(), cache: new InMemoryServerCache() };
    const first = await startServer(world, { pay: 0 }, bus);
    const second = await startServer(world, { pay: 0 }, bus);
    const turn = await liveTurn(world, first);

    // The broker refuses every event that carries a message: the row stored for the run carries it instead.
    const publish = bus.pubsub.publish.bind(bus.pubsub);
    const refused: unknown[] = [];
    vi.spyOn(bus.pubsub, 'publish').mockImplementation(async (topic, event) => {
      if (event.type !== 'signal-enqueued') return publish(topic, event);
      refused.push(event.data);
      throw new Error('broker unavailable');
    });
    const wake = { ...turn.target, ifIdle: { behavior: 'wake' as const } };
    const sent = second.agent.sendSignal({ type: 'user-message', contents: 'stored note' }, wake);
    expect(await sent.accepted).toMatchObject({ action: 'deliver', runId: turn.runId });
    expect(refused).toEqual([expect.objectContaining({ runId: turn.runId, stored: true })]);

    turn.release();
    await turn.done;
    expect(world.modelCalls.filter(call => call.includes('stored note'))).toHaveLength(1);
    expect(await second.memoryStore.listPendingSignals({ threadId: turn.memory.thread })).toEqual([]);
    expect((await drain(await second.agent.stream('next question', { memory: turn.memory }))).text).toBe('ok');
    expect(world.prompts.at(-1)!.split('stored note')).toHaveLength(2);
  }, 60_000);

  it('a message sent while another is still finding the run reaches the run as that one does', async () => {
    const world = newWorld();
    const first = await startServer(world, { pay: 0 });
    const second = await startServer(world, { pay: 0 });
    const turn = await liveTurn(world, first);

    const wake = { ...turn.target, ifIdle: { behavior: 'wake' as const } };
    // Sent together, on a server that shares no bus with the run: the second joins the first's attempt to find the
    // thread's run, and is stored for that run after it.
    const firstNote = second.agent.sendSignal({ type: 'user-message', contents: 'first note' }, wake);
    const secondNote = second.agent.sendSignal({ type: 'user-message', contents: 'second note' }, wake);
    expect(await firstNote.accepted).toMatchObject({ action: 'deliver', runId: turn.runId });
    expect(await secondNote.accepted).toMatchObject({ action: 'deliver', runId: turn.runId });

    turn.release();
    await turn.done;
    // The run's last model call was shown both.
    expect(world.prompts.at(-1)).toContain('first note');
    expect(world.prompts.at(-1)).toContain('second note');
    expect(await second.memoryStore.listPendingSignals({ threadId: turn.memory.thread })).toEqual([]);
    // Nothing was left queued on the sending server to replay into its next turn.
    expect((await drain(await second.agent.stream('next question', { memory: turn.memory }))).text).toBe('ok');
    expect(world.prompts.at(-1)!.split('first note')).toHaveLength(2);
    expect(world.prompts.at(-1)!.split('second note')).toHaveLength(2);
  }, 60_000);

  it('a message whose run ends before its row is stored is refused, not reported delivered, and a retry starts a turn', async () => {
    const world = newWorld();
    const first = await startServer(world, { pay: 0 });
    const second = await startServer(world, { pay: 0 });
    const turn = await liveTurn(world, first);

    // The sender found the run; the run ends and closes before the sender's row goes in.
    const enqueue = second.memoryStore.enqueuePendingSignal!.bind(second.memoryStore);
    let racedClose = false;
    vi.spyOn(second.memoryStore, 'enqueuePendingSignal').mockImplementation(async args => {
      if (!racedClose && args.toRunId === turn.runId) {
        racedClose = true;
        turn.release();
        await turn.done;
        expect(
          await until(
            async () => (await first.memoryStore.getSignalRun({ threadId: turn.memory.thread })) !== turn.runId,
          ),
        ).toBe(true);
      }
      return enqueue(args);
    });
    const wake = { ...turn.target, ifIdle: { behavior: 'wake' as const } };
    const sent = second.agent.sendSignal({ type: 'user-message', contents: 'late note' }, wake);
    expect(await sent.accepted).toMatchObject({ action: 'blocked', reason: 'thread-blocked', runId: turn.runId });
    expect(racedClose).toBe(true);
    // Nothing took it, and nothing keeps it for a later turn.
    expect(world.modelCalls.some(call => call.includes('late note'))).toBe(false);
    expect(await second.memoryStore.listPendingSignals({ threadId: turn.memory.thread })).toEqual([]);

    // The thread is idle now: the retry starts a turn that takes it once.
    const retried = second.agent.sendSignal({ type: 'user-message', contents: 'late note' }, wake);
    const accepted = await retried.accepted;
    expect(accepted.action).toBe('wake');
    if (accepted.action === 'wake') await drain(accepted.output);
    expect(world.modelCalls.filter(call => call.includes('late note'))).toHaveLength(1);
  }, 60_000);

  it('a message the caller cancels while the store is slow to name the thread holder stops with the caller’s reason', async () => {
    const world = newWorld();
    const first = await startServer(world, { pay: 0 });
    const second = await startServer(world, { pay: 0 });
    const turn = await liveTurn(world, first);

    // The store never answers which run holds the thread.
    const read = vi.spyOn(second.memoryStore, 'getSignalRun').mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const sent = second.agent.sendSignal(note, {
      ...turn.target,
      ifIdle: { behavior: 'wake', streamOptions: { abortSignal: controller.signal } },
    });
    const settled = sent.accepted.then(
      () => 'resolved',
      error => error,
    );
    expect(await until(() => read.mock.calls.length > 0)).toBe(true);
    controller.abort(reason);
    // Bounded, so a wait that never ends fails here instead of at the test timeout.
    const outcome = await Promise.race([
      settled,
      new Promise(resolve => setTimeout(() => resolve('still waiting'), 10_000)),
    ]);
    expect(outcome).toBe(reason);

    read.mockRestore();
    turn.release();
    expect((await turn.done).text).toBe('ok');
    expect(world.modelCalls.some(call => call.includes('also add a note'))).toBe(false);
  }, 60_000);
});
