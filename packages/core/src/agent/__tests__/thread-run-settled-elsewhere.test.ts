/**
 * A thread follower gets the end of a run that another process finished (COR-1690).
 *
 * On the evented engine the process that starts a run relays its output to the thread stream, while workers execute
 * its steps. When the starting process exits during a deploy, a worker still finishes the run and releases the
 * thread lease, but nothing relayed the rest of the output or a terminal event: followers reported the run as having
 * lost its lease, although it completed and its messages were saved. The worker that settles the run now announces
 * its end on the thread, and a follower reads what it missed from the run's log, which a cache shared by every
 * process keeps.
 *
 * Each process is its own module registry (its own thread runtime and run registry). They share storage, a broker
 * with one lease table and, unless a case says otherwise, a server cache.
 */
import { EventEmitter } from 'node:events';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';

vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '300';
});

import { MastraServerCache } from '../../cache/base';
import { InMemoryServerCache } from '../../cache/inmemory';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { Event, EventCallback, SubscribeOptions } from '../../events/types';
import { LeasingBrokerConnection } from '../../mastra/test-utils/shared-broker';
import { InMemoryStore } from '../../storage/mock';

const RESOURCE = 'settled-elsewhere-user';
const LEASE_LOST = 'lost its lease before publishing a terminal event';
const ANSWER = 'the final answer';

/** A cache every process reaches, as Redis would be. Not an `InMemoryServerCache`, which counts as process-local. */
class SharedServerCache extends MastraServerCache {
  readonly #inner = new InMemoryServerCache({ ttlMs: 0, maxSize: 100_000 });
  constructor() {
    super({ name: 'SharedServerCache' });
  }
  get(key: string) {
    return this.#inner.get(key);
  }
  listLength(key: string) {
    return this.#inner.listLength(key);
  }
  set(key: string, value: unknown, ttlMs?: number) {
    return this.#inner.set(key, value, ttlMs);
  }
  listPush(key: string, value: unknown) {
    return this.#inner.listPush(key, value);
  }
  listFromTo(key: string, from: number, to?: number) {
    return this.#inner.listFromTo(key, from, to);
  }
  delete(key: string) {
    return this.#inner.delete(key);
  }
  clear() {
    return this.#inner.clear();
  }
  increment(key: string) {
    return this.#inner.increment(key);
  }
  override listPushIndexed(listKey: string, counterKey: string, value: Record<string, unknown>, ttlMs?: number) {
    return this.#inner.listPushIndexed(listKey, counterKey, value, ttlMs);
  }
}

/** One process's broker connection. Once `dead`, the process is gone: it neither sends nor receives anything. */
class ProcessConnection extends LeasingBrokerConnection {
  dead = false;
  /** Delay of each thread-stream `stream-part` this process publishes, for a relay that is slow but alive. */
  partDelayMs = 0;
  readonly #wrapped = new Map<EventCallback, Map<string, EventCallback>>();

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    if (this.dead) return;
    if (this.partDelayMs && (event.data as { type?: string } | undefined)?.type === 'stream-part') {
      await new Promise(resolve => setTimeout(resolve, this.partDelayMs));
      if (this.dead) return;
    }
    return super.publish(topic, event, options);
  }
  override subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions) {
    const wrapped: EventCallback = (event, ack) => (this.dead ? undefined : cb(event, ack));
    let byTopic = this.#wrapped.get(cb);
    if (!byTopic) this.#wrapped.set(cb, (byTopic = new Map()));
    byTopic.set(topic, wrapped);
    return super.subscribe(topic, wrapped, options);
  }
  override unsubscribe(topic: string, cb: EventCallback) {
    return super.unsubscribe(topic, this.#wrapped.get(cb)?.get(topic) ?? cb);
  }
  override acquireLease(key: string, owner: string, ttlMs: number) {
    if (this.dead) return Promise.reject(new Error('process exited'));
    return super.acquireLease(key, owner, ttlMs);
  }
  override renewLease(key: string, owner: string, ttlMs: number) {
    if (this.dead) return Promise.reject(new Error('process exited'));
    return super.renewLease(key, owner, ttlMs);
  }
  override releaseLease(key: string, owner: string) {
    if (this.dead) return Promise.reject(new Error('process exited'));
    return super.releaseLease(key, owner);
  }
  override transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    if (this.dead) return Promise.reject(new Error('process exited'));
    return super.transferLease(key, fromOwner, toOwner, ttlMs);
  }
}

type Engine = 'native evented engine' | 'EventedAgent';

/**
 * Processes running one agent. Its model asks for `step` once, then answers (or fails, with `answer: 'fail'`).
 * `step` waits on `toolGate`, so a case can stop a process while the run is mid-way, part of its output relayed.
 */
async function cluster(
  engine: Engine,
  {
    sharedCache = true,
    requireApproval = false,
    answer = 'answer',
  }: { sharedCache?: boolean; requireApproval?: boolean; answer?: 'answer' | 'fail' | 'blocked' } = {},
) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const leases = new EventEmitterPubSub();
  const storage = new InMemoryStore();
  const cache = sharedCache ? new SharedServerCache() : undefined;
  const toolEntered = Promise.withResolvers<void>();
  const toolGate = Promise.withResolvers<void>();
  let calls = 0;
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const call = ++calls;
      if (call > 1 && answer === 'fail') throw new Error('model unavailable');
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(call === 1
            ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'step', input: '{}' }]
            : [
                { type: 'text-start' as const, id: 'text' },
                { type: 'text-delta' as const, id: 'text', delta: ANSWER },
                { type: 'text-end' as const, id: 'text' },
              ]),
          {
            type: 'finish',
            finishReason: call === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ]),
      };
    },
  });
  const connections: ProcessConnection[] = [];
  const instances: Array<{ shutdown: () => Promise<void> }> = [];

  /** Boot a process: a fresh module registry sharing only storage, the broker and the cache. */
  async function boot(workers: boolean) {
    vi.resetModules();
    const { Mastra } = await import('../../mastra');
    const { Agent } = await import('../agent');
    const { createEventedAgent } = await import('../durable/create-evented-agent');
    const { createTool } = await import('../../tools');
    const { MockMemory } = await import('../../memory/mock');
    const pubsub = new ProcessConnection(emitter, true, leases);
    connections.push(pubsub);
    const step = createTool({
      id: 'step',
      description: 'Do the step',
      inputSchema: z.object({}),
      requireApproval,
      execute: async () => {
        toolEntered.resolve();
        await toolGate.promise;
        return { done: true };
      },
    });
    const base = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model,
      memory: new MockMemory({ storage }),
      tools: { step },
      // Blocks the answer, as a moderation processor would.
      ...(answer === 'blocked'
        ? {
            outputProcessors: [
              {
                id: 'moderation',
                processOutputResult: ({ abort }: { abort: (reason: string) => never }) => abort('answer blocked'),
              },
            ],
          }
        : {}),
    });
    const mastra = new Mastra({
      agents: { agent: engine === 'EventedAgent' ? createEventedAgent({ agent: base, pubsub }) : base },
      ...(engine === 'native evented engine' ? { durable: { executionEngine: 'evented' as const } } : {}),
      storage,
      pubsub,
      ...(cache ? { cache } : {}),
      ...(workers ? {} : { workers: false }),
      logger: false,
    });
    instances.push(mastra);
    if (workers) await mastra.startWorkers();
    return { mastra, pubsub, agent: mastra.getAgent('agent') as any };
  }

  onTestFinished(async () => {
    toolGate.resolve();
    for (const instance of instances) await instance.shutdown().catch(() => {});
    for (const connection of connections) await connection.close();
  });

  return { boot, toolEntered, toolGate };
}

/** Follow a thread with run statuses, recording what arrives. */
async function follow(agent: any, threadId: string) {
  const subscription = await agent.subscribeToThread({ resourceId: RESOURCE, threadId, withRunStatus: true });
  const parts: any[] = [];
  void (async () => {
    for await (const part of subscription.stream) parts.push(part);
  })();
  onTestFinished(() => subscription.unsubscribe());
  const count = (type: string) => parts.filter(part => part.type === type).length;
  return {
    types: () => parts.map(part => part.type),
    count,
    statuses: () => parts.filter(part => part.type === 'thread-run-status').map(part => part.payload.status),
    errors: () => parts.filter(part => part.type === 'error').map(part => String(part.payload?.error)),
    texts: () => parts.filter(part => part.type === 'text-delta').map(part => part.payload?.text),
  };
}

async function startRun(agent: any, threadId: string, options: Record<string, unknown> = {}) {
  const output = await agent.stream('Do the step, then answer.', {
    memory: { thread: threadId, resource: RESOURCE },
    ...options,
  });
  void (async () => {
    try {
      for await (const _ of output.fullStream);
    } catch {}
  })();
  return output as { runId: string };
}

/** The starting process exits during a deploy: it shuts down, then is gone. */
async function exitProcess(process: { mastra: { shutdown: () => Promise<void> }; pubsub: ProcessConnection }) {
  await process.mastra.shutdown();
  process.pubsub.dead = true;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.each(['native evented engine', 'EventedAgent'] as const)('%s', engine => {
  it.each(['another process', 'the worker that finished the run'] as const)(
    'a follower on %s gets the rest of a run whose starting process exited, and its success',
    async followerOn => {
      const { boot, toolEntered, toolGate } = await cluster(engine);
      const threadId = `exited-${followerOn.split(' ').join('-')}`;
      const api = await boot(false);
      const worker = await boot(true);
      const observer = followerOn === 'another process' ? await boot(false) : worker;
      const follower = await follow(observer.agent, threadId);

      await startRun(api.agent, threadId);
      await toolEntered.promise;
      await vi.waitFor(() => expect(follower.types()).toContain('tool-call'), { timeout: 5_000 });

      await exitProcess(api);
      toolGate.resolve();

      await vi.waitFor(() => expect(follower.statuses()).toEqual(['success']), { timeout: 10_000 });
      // Past several lease TTLs: no lease check fails the run afterwards, and nothing arrives twice.
      await sleep(1_000);
      expect(follower.errors()).toEqual([]);
      expect(follower.statuses()).toEqual(['success']);
      expect(follower.texts()).toEqual([ANSWER]);
      for (const type of ['start', 'tool-call', 'tool-result', 'finish']) expect(follower.count(type)).toBe(1);
    },
    30_000,
  );

  // The settling worker announces the end while the starting process may still be relaying. Delays below and above
  // the follower's quiet period let either the relay or the run log end the stream; neither may duplicate it.
  it.each([30, 250])(
    'a follower gets every part once when the live starting process relays %ims behind each part',
    async delayMs => {
      const { boot, toolEntered, toolGate } = await cluster(engine);
      const threadId = `lagging-${delayMs}`;
      const api = await boot(false);
      const worker = await boot(true);
      const observer = await boot(false);
      const follower = await follow(observer.agent, threadId);

      await startRun(api.agent, threadId);
      await toolEntered.promise;
      api.pubsub.partDelayMs = delayMs;
      toolGate.resolve();

      await vi.waitFor(() => expect(follower.statuses()).toEqual(['success']), { timeout: 10_000 });
      // Long enough for the relay to publish everything it held back, and its `run-completed`.
      await sleep(4_000);
      expect(follower.errors()).toEqual([]);
      expect(follower.statuses()).toEqual(['success']);
      expect(follower.texts()).toEqual([ANSWER]);
      for (const type of ['start', 'tool-call', 'tool-result', 'finish']) expect(follower.count(type)).toBe(1);
      void worker;
    },
    30_000,
  );

  it('a follower still reports a lost lease when no process finishes the run', async () => {
    const { boot, toolEntered } = await cluster(engine);
    const threadId = 'nobody-finishes';
    const api = await boot(false);
    const worker = await boot(true);
    const observer = await boot(false);
    const follower = await follow(observer.agent, threadId);

    await startRun(api.agent, threadId);
    await toolEntered.promise;
    await vi.waitFor(() => expect(follower.types()).toContain('tool-call'), { timeout: 5_000 });

    await exitProcess(api);
    worker.pubsub.dead = true;

    await vi.waitFor(() => expect(follower.errors()).toEqual([expect.stringContaining(LEASE_LOST)]), {
      timeout: 10_000,
    });
    expect(follower.statuses()).toEqual([]);
  }, 30_000);

  it('a run parked on an approval stays parked for a follower when its starting process exits', async () => {
    const { boot } = await cluster(engine, { requireApproval: true });
    const threadId = 'parked';
    const api = await boot(false);
    await boot(true);
    const observer = await boot(false);
    const follower = await follow(observer.agent, threadId);

    await startRun(api.agent, threadId);
    await vi.waitFor(() => expect(follower.types()).toContain('tool-call-approval'), { timeout: 5_000 });

    await exitProcess(api);
    await sleep(1_500);
    expect(follower.errors()).toEqual([]);
    expect(follower.statuses()).toEqual(['suspended']);
    expect(follower.count('tool-call-approval')).toBe(1);
  }, 30_000);

  it('a follower still reports a lost lease when the cache is process-local', async () => {
    const { boot, toolEntered, toolGate } = await cluster(engine, { sharedCache: false });
    const threadId = 'process-local-cache';
    const api = await boot(false);
    await boot(true);
    const observer = await boot(false);
    const follower = await follow(observer.agent, threadId);

    await startRun(api.agent, threadId);
    await toolEntered.promise;
    await vi.waitFor(() => expect(follower.types()).toContain('tool-call'), { timeout: 5_000 });

    await exitProcess(api);
    toolGate.resolve();

    await vi.waitFor(() => expect(follower.errors()).toEqual([expect.stringContaining(LEASE_LOST)]), {
      timeout: 10_000,
    });
    await sleep(1_000);
    expect(follower.statuses()).toEqual([]);
    expect(follower.texts()).toEqual([]);
  }, 30_000);

  // A follower reports how a run ended the same way whether the starting process relayed the end or exited before it.
  // On this engine a model failure, a cancel and a blocked answer all end the loop with `workflow.end`.
  describe.each([
    { outcome: 'fails', answer: 'fail', status: 'failed', endPart: 'error' },
    { outcome: 'is canceled', answer: 'answer', status: 'aborted', endPart: 'abort' },
    { outcome: 'is blocked by a processor', answer: 'blocked', status: 'failed', endPart: 'tripwire' },
  ] as const)('a run that $outcome', ({ answer, status, endPart }) => {
    it.each(['stays alive', 'exits'] as const)(
      `is reported ${status} when its starting process %s`,
      async starter => {
        const { boot, toolEntered, toolGate } = await cluster(engine, { answer });
        const threadId = `outcome-${status}-${endPart}-${starter.replace(' ', '-')}`;
        const api = await boot(false);
        const worker = await boot(true);
        const observer = await boot(false);
        const follower = await follow(observer.agent, threadId);

        const { runId } = await startRun(api.agent, threadId);
        await toolEntered.promise;
        await vi.waitFor(() => expect(follower.types()).toContain('tool-call'), { timeout: 5_000 });

        if (starter === 'exits') await exitProcess(api);
        if (status === 'aborted') {
          const observed = await worker.agent.observe(runId);
          await observed.abort();
          observed.detach();
        }
        toolGate.resolve();

        await vi.waitFor(() => expect(follower.statuses()).toEqual([status]), { timeout: 10_000 });
        await sleep(1_000);
        expect(follower.statuses()).toEqual([status]);
        expect(follower.count(endPart)).toBe(1);
        expect(follower.errors().filter(error => error.includes(LEASE_LOST))).toEqual([]);
      },
      30_000,
    );
  });
});
