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
import { randomUUID } from 'node:crypto';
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

const isThreadTopic = (topic: string) => topic.startsWith('agent.thread-stream.');

/**
 * Thread topics keep every event and replay them to a new subscriber, and runs are trimmed from them, as Redis
 * Streams does. The trim keeps the same events Redis Streams keeps.
 */
class ThreadTopics {
  readonly events = new Map<string, Event[]>();
  readonly subscribers = new Map<string, Set<EventCallback>>();

  trim(topic: string, runId: string, producedBefore?: number, retainTerminalEvents?: boolean) {
    this.events.set(
      topic,
      (this.events.get(topic) ?? []).filter(event => {
        const data = event.data as { type?: string; status?: string; producedAt?: unknown; pinned?: unknown };
        if (event.runId !== runId) return true;
        if (
          retainTerminalEvents &&
          data?.status !== 'suspended' &&
          ['run-registered', 'run-completed', 'run-failed', 'run-aborted'].includes(data?.type ?? '')
        ) {
          return true;
        }
        if (producedBefore === undefined) return false;
        return typeof data?.producedAt !== 'number' || data.producedAt > producedBefore || !!data.pinned;
      }),
    );
  }
}

/** One process's broker connection. Once `dead`, the process is gone: it neither sends nor receives anything. */
class ProcessConnection extends LeasingBrokerConnection {
  dead = false;
  /** Delay of each thread-stream `stream-part` this process publishes, for a relay that is slow but alive. */
  partDelayMs = 0;
  /** Delay of the `run-execution-ended` this process publishes, so it lands after the relay trimmed the run. */
  executionEndedDelayMs = 0;
  readonly #wrapped = new Map<EventCallback, Map<string, EventCallback>>();
  readonly #threads: ThreadTopics;

  constructor(emitter: EventEmitter, leases: EventEmitterPubSub, threads: ThreadTopics) {
    super(emitter, true, leases);
    this.#threads = threads;
  }

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    if (this.dead) return;
    const type = (event.data as { type?: string } | undefined)?.type;
    const delayMs =
      type === 'stream-part' ? this.partDelayMs : type === 'run-execution-ended' ? this.executionEndedDelayMs : 0;
    if (delayMs) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      if (this.dead) return;
    }
    if (!isThreadTopic(topic)) return super.publish(topic, event, options);
    const stamped = { ...event, id: randomUUID(), createdAt: new Date() } as Event;
    this.#threads.events.set(topic, [...(this.#threads.events.get(topic) ?? []), stamped]);
    for (const subscriber of [...(this.#threads.subscribers.get(topic) ?? [])]) {
      await subscriber(stamped, async () => {});
    }
  }
  override async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions) {
    let replaying = isThreadTopic(topic);
    const queued: Event[] = [];
    const wrapped: EventCallback = (event, ack) => {
      if (this.dead) return;
      if (replaying) {
        queued.push(event);
        return;
      }
      return cb(event, ack);
    };
    let byTopic = this.#wrapped.get(cb);
    if (!byTopic) this.#wrapped.set(cb, (byTopic = new Map()));
    byTopic.set(topic, wrapped);
    if (!isThreadTopic(topic)) return super.subscribe(topic, wrapped, options);
    const subscribers = this.#threads.subscribers.get(topic) ?? new Set();
    subscribers.add(wrapped);
    this.#threads.subscribers.set(topic, subscribers);
    const backlog = [...(this.#threads.events.get(topic) ?? [])];
    // Like Redis Streams, the backlog is read after subscribe() returns, and before later events.
    setTimeout(
      () =>
        void (async () => {
          for (const event of backlog) if (!this.dead) await cb(event, async () => {});
          while (queued.length) {
            const event = queued.shift()!;
            if (!this.dead) await cb(event, async () => {});
          }
          replaying = false;
        })(),
      0,
    );
  }
  override unsubscribe(topic: string, cb: EventCallback) {
    const wrapped = this.#wrapped.get(cb)?.get(topic) ?? cb;
    if (isThreadTopic(topic)) {
      this.#threads.subscribers.get(topic)?.delete(wrapped);
      return Promise.resolve();
    }
    return super.unsubscribe(topic, wrapped);
  }
  override async trimTopic(
    topic: string,
    options: { runId: string; producedBefore?: number; retainTerminalEvents?: boolean },
  ) {
    if (this.dead || !isThreadTopic(topic)) return;
    this.#threads.trim(topic, options.runId, options.producedBefore, options.retainTerminalEvents);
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
 * With `holdAnswer`, the tool returns at once and the answer waits on `answerGate` instead, after step 1 is saved.
 * With `secondStep` as well, the model's second call asks for `step` again, and that call waits on `toolGate`.
 */
async function cluster(
  engine: Engine,
  {
    sharedCache = true,
    requireApproval = false,
    answer = 'answer',
    holdAnswer = false,
    secondStep = false,
  }: {
    sharedCache?: boolean;
    requireApproval?: boolean;
    answer?: 'answer' | 'fail' | 'blocked';
    holdAnswer?: boolean;
    secondStep?: boolean;
  } = {},
) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const leases = new EventEmitterPubSub();
  const threads = new ThreadTopics();
  const storage = new InMemoryStore();
  const cache = sharedCache ? new SharedServerCache() : undefined;
  const toolEntered = Promise.withResolvers<void>();
  const toolGate = Promise.withResolvers<void>();
  const answerEntered = Promise.withResolvers<void>();
  const answerGate = Promise.withResolvers<void>();
  if (holdAnswer && !secondStep) toolGate.resolve();
  let calls = 0;
  let toolCalls = 0;
  const model = new MockLanguageModelV2({
    doStream: async () => {
      const call = ++calls;
      if (call > 1 && holdAnswer) {
        answerEntered.resolve();
        await answerGate.promise;
      }
      const asksStep = call === 1 || (secondStep && call === 2);
      if (!asksStep && answer === 'fail') throw new Error('model unavailable');
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(asksStep
            ? [{ type: 'tool-call' as const, toolCallId: `call-${call}`, toolName: 'step', input: '{}' }]
            : [
                { type: 'text-start' as const, id: 'text' },
                { type: 'text-delta' as const, id: 'text', delta: ANSWER },
                { type: 'text-end' as const, id: 'text' },
              ]),
          {
            type: 'finish',
            finishReason: asksStep ? 'tool-calls' : 'stop',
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
    const pubsub = new ProcessConnection(emitter, leases, threads);
    connections.push(pubsub);
    const step = createTool({
      id: 'step',
      description: 'Do the step',
      inputSchema: z.object({}),
      requireApproval,
      execute: async () => {
        if (secondStep && ++toolCalls === 1) return { done: true };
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
    answerGate.resolve();
    for (const instance of instances) await instance.shutdown().catch(() => {});
    for (const connection of connections) await connection.close();
  });

  const threadTopic = (threadId: string) => `agent.thread-stream.${encodeURIComponent(`${RESOURCE}\u0000${threadId}`)}`;
  /** The thread topic's retained event types for the thread, in order. */
  const retainedTypes = (threadId: string) =>
    (threads.events.get(threadTopic(threadId)) ?? []).map(event => {
      const data = event.data as { type?: string; part?: { type?: string } };
      return data.type === 'stream-part' ? `part:${data.part?.type}` : data.type;
    });
  /**
   * Drop the parts produced so far from the topic, keeping pinned ones, as the relay does once storage holds a step.
   * The relay only does it for saves it sees, which a step saved by a worker in another process is not.
   */
  const trimSaved = (threadId: string) => {
    const topic = threadTopic(threadId);
    const runIds = new Set((threads.events.get(topic) ?? []).map(event => event.runId));
    for (const runId of runIds) threads.trim(topic, runId, Date.now());
  };

  return { boot, toolEntered, toolGate, answerEntered, answerGate, retainedTypes, trimSaved };
}

/** Follow a thread with run statuses, recording what arrives. */
async function follow(agent: any, threadId: string, { withInitialHistory = false } = {}) {
  const subscription = await agent.subscribeToThread({
    resourceId: RESOURCE,
    threadId,
    withRunStatus: true,
    withInitialHistory,
  });
  const parts: any[] = [];
  void (async () => {
    for await (const part of subscription.stream) parts.push(part);
  })();
  onTestFinished(() => subscription.unsubscribe());
  // A session is open for a moment before anything else happens on the thread. Followers only trust a run that
  // registered past a clock margin after they subscribed (one renewal interval, 100 ms here).
  await sleep(250);
  const count = (type: string) => parts.filter(part => part.type === type).length;
  return {
    /** What a session shows: the stream's parts, and with history, the saved messages' parts. */
    history: () =>
      parts
        .find(part => part.type === 'thread-history')
        ?.payload.messages.flatMap((message: any) => (message.content?.parts ?? []).map((part: any) => part.type)) ??
      [],
    types: () => parts.map(part => part.type),
    count,
    statuses: () => parts.filter(part => part.type === 'thread-run-status').map(part => part.payload.status),
    errors: () =>
      parts
        .filter(part => part.type === 'error')
        .map(part => String(part.payload?.error?.message ?? part.payload?.error)),
    texts: () => parts.filter(part => part.type === 'text-delta').map(part => part.payload?.text),
    toolCallIds: () => parts.filter(part => part.type === 'tool-call').map(part => part.payload?.toolCallId),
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

  // A subscriber that opens the thread after a run ended replays the run from the thread topic. When the starting
  // process relayed the run, it must get exactly what it got before `run-execution-ended` existed (values pinned on
  // `main`), even though that event can sit in the backlog before the relay's own `run-completed`. When the starting
  // process exited, it now gets the outcome; on `main` it got nothing at all.
  describe.each([
    {
      answer: 'answer',
      relayed: { types: ['thread-run-status'], statuses: ['success'], errors: [] },
      exited: { types: ['thread-run-status'], statuses: ['success'], errors: [] },
    },
    {
      answer: 'fail',
      relayed: { types: ['error', 'thread-run-status'], statuses: ['failed'], errors: ['model unavailable'] },
      exited: { types: ['thread-run-status'], statuses: ['failed'], errors: [] },
    },
  ] as const)('a subscriber joining after a run that ended with $answer', ({ answer, relayed, exited }) => {
    it.each([
      ['stays alive', false],
      ['stays alive', true],
      ['exits', false],
      ['exits', true],
    ] as const)(
      'when its starting process %s (history: %s)',
      async (starter, withInitialHistory) => {
        const { boot, toolEntered, toolGate, retainedTypes } = await cluster(engine, { answer });
        const threadId = `late-${answer}-${starter.replace(' ', '-')}-${withInitialHistory}`;
        const api = await boot(false);
        await boot(true);
        await startRun(api.agent, threadId);
        await toolEntered.promise;
        if (starter === 'exits') await exitProcess(api);
        // The relay lags, so the settling worker's announcement lands among the parts it relays.
        else api.pubsub.partDelayMs = 50;
        toolGate.resolve();
        const ended = starter === 'exits' ? 'run-execution-ended' : 'run-completed';
        await vi.waitFor(() => expect(retainedTypes(threadId)).toContain(ended), { timeout: 10_000 });
        await sleep(1_000);
        if (starter === 'stays alive' && answer === 'fail') {
          // A failed run's output stays on the topic for a while, with the announcement before the relay's end.
          const retained = retainedTypes(threadId);
          expect(retained).toContain('run-execution-ended');
          expect(retained.indexOf('run-execution-ended')).toBeLessThan(retained.indexOf('run-completed'));
        }

        const joiner = await boot(false);
        const follower = await follow(joiner.agent, threadId, { withInitialHistory });
        await sleep(1_500);
        const expected = starter === 'exits' ? exited : relayed;
        expect({ types: follower.types(), statuses: follower.statuses(), errors: follower.errors() }).toEqual({
          ...expected,
          types: withInitialHistory ? ['thread-history', ...expected.types] : expected.types,
        });
      },
      30_000,
    );
  });

  // The thread topic drops the parts storage holds, keeping `start`, so a subscriber joining mid-run gets only the
  // unsaved output; the run log keeps them all. A tab that reopens after the starting process stopped relaying holds
  // only parts produced before it opened, so nothing tells it where its history ends in that log. Its end stays with
  // the lease, as on `main`: it must not be resent the saved step, which a session would show twice.
  it.each([false, true])(
    'a subscriber joining after the starting process stopped relaying is not resent a saved step, since it holds no part produced after it joined (history: %s)',
    async withInitialHistory => {
      const { boot, answerEntered, answerGate, trimSaved } = await cluster(engine, { holdAnswer: true });
      const threadId = `midrun-${withInitialHistory}`;
      const api = await boot(false);
      await boot(true);
      await startRun(api.agent, threadId, { savePerStep: true });
      await answerEntered.promise;
      await sleep(1_000);
      trimSaved(threadId);
      await exitProcess(api);

      const joiner = await boot(false);
      const follower = await follow(joiner.agent, threadId, { withInitialHistory });
      await sleep(500);
      answerGate.resolve();

      await vi.waitFor(() => expect(follower.errors()).toEqual([expect.stringContaining(LEASE_LOST)]), {
        timeout: 10_000,
      });
      await sleep(1_000);
      expect(follower.types()).toEqual(withInitialHistory ? ['thread-history', 'start', 'error'] : ['start', 'error']);
      if (withInitialHistory) expect(follower.history()).toContain('tool-invocation');
    },
    30_000,
  );

  // The incident: during a deploy, a session reconnects to a new process minutes after its run started, once the run's
  // first step is saved. It gets the run's later output live from the old process, which then exits; a worker finishes
  // the run. A part produced after the session read its history proves that nothing after it in the run log is in that
  // history, so the session gets the rest from the log.
  it.each([false, true])(
    'a session that reconnected mid-run gets the rest once the starting process exits (history: %s)',
    async withInitialHistory => {
      const { boot, answerEntered, answerGate, toolEntered, toolGate, trimSaved } = await cluster(engine, {
        holdAnswer: true,
        secondStep: true,
      });
      const threadId = `reconnected-${withInitialHistory}`;
      const api = await boot(false);
      await boot(true);
      await startRun(api.agent, threadId, { savePerStep: true });
      await answerEntered.promise;
      await sleep(1_000);
      trimSaved(threadId);

      const joiner = await boot(false);
      const follower = await follow(joiner.agent, threadId, { withInitialHistory });
      await sleep(500);
      answerGate.resolve();
      await toolEntered.promise;
      await vi.waitFor(() => expect(follower.toolCallIds()).toEqual(['call-2']), { timeout: 5_000 });

      await exitProcess(api);
      toolGate.resolve();

      await vi.waitFor(() => expect(follower.statuses()).toEqual(['success']), { timeout: 10_000 });
      await sleep(1_000);
      expect(follower.errors()).toEqual([]);
      expect(follower.statuses()).toEqual(['success']);
      // Nothing of step 1, which storage holds, is resent; the rest of step 2 and the answer arrive once.
      expect(follower.toolCallIds()).toEqual(['call-2']);
      expect(follower.count('tool-result')).toBe(1);
      expect(follower.texts()).toEqual([ANSWER]);
      expect(follower.count('finish')).toBe(1);
      if (withInitialHistory) expect(follower.history()).toContain('tool-invocation');
    },
    30_000,
  );

  // The boundary: parts a session receives live after it joined can still have been produced before it read its
  // history, when the relay lags behind the run. Receiving one proves nothing; only its production time does. Here
  // every part the session gets was produced before it joined, so it keeps the lease error rather than being resent
  // the end of step 1, which its history already holds.
  it('a session that only received parts produced before it joined is not resent saved output', async () => {
    const { boot, answerEntered, answerGate } = await cluster(engine, { holdAnswer: true });
    const threadId = 'lagging-relay-join';
    const api = await boot(false);
    await boot(true);
    api.pubsub.partDelayMs = 400;
    await startRun(api.agent, threadId, { savePerStep: true });
    await answerEntered.promise;
    await sleep(300);

    const joiner = await boot(false);
    const follower = await follow(joiner.agent, threadId, { withInitialHistory: true });
    await sleep(500);
    await exitProcess(api);
    answerGate.resolve();

    await vi.waitFor(() => expect(follower.errors()).toEqual([expect.stringContaining(LEASE_LOST)]), {
      timeout: 10_000,
    });
    await sleep(1_000);
    expect(follower.history()).toContain('tool-invocation');
    expect(follower.count('tool-call')).toBe(0);
    expect(follower.count('tool-result')).toBe(0);
    expect(follower.statuses()).toEqual([]);
  }, 30_000);

  // The settling worker's announcement can land after the relay trimmed the finished run from the thread topic; a
  // later trim removes it, so it does not pile up for every subscriber that replays the topic.
  it.runIf(engine === 'native evented engine')(
    'a finished run leaves no announcement on the thread topic',
    async () => {
      const { boot, toolGate, retainedTypes } = await cluster(engine);
      const threadId = 'announcement-trimmed';
      const api = await boot(false);
      const worker = await boot(true);
      worker.pubsub.executionEndedDelayMs = 500;
      toolGate.resolve();
      await startRun(api.agent, threadId);
      await vi.waitFor(() => expect(retainedTypes(threadId)).toEqual(['run-registered', 'run-completed']), {
        timeout: 10_000,
      });
      await vi.waitFor(
        () => expect(retainedTypes(threadId)).toEqual(['run-registered', 'run-completed', 'run-execution-ended']),
        { timeout: 10_000 },
      );
      await vi.waitFor(() => expect(retainedTypes(threadId)).toEqual(['run-registered', 'run-completed']), {
        timeout: 40_000,
        interval: 1_000,
      });
    },
    60_000,
  );
});
