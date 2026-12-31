/**
 * Signals sent from one replica to a thread whose run another replica holds,
 * when the agents keep pending signals in memory storage. Two Mastra instances
 * stand in for two replicas: each has its own pubsub client, so each has its
 * own thread runtime, while both share the pubsub's events and one lease
 * table, as two processes share Redis. The sending replica runs no workers.
 */
import { EventEmitter } from 'node:events';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import type { MastraMemory } from '../../../memory/memory';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../../storage/domains/memory/inmemory';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { agentThreadStreamTopic } from '../../thread-stream-topic';
import { createEventedAgent } from '../create-evented-agent';
import { itOnLease } from '../../../agent/__tests__/on-thread-lease';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => (release = resolve));
  return { promise, release };
}

/** The in-memory memory storage, read and written by every replica of the test, as a shared database is. */
class SharedMemory extends InMemoryMemory {
  /** Runs before each claim reaches the store. */
  beforeClaim?: (runId: string) => Promise<void>;
  /** Runs before a run is named the thread's signal run, which preparation does right before the run registers. */
  beforeSetSignalRun?: (runId: string) => Promise<void>;

  constructor() {
    super({ db: new InMemoryDB() });
  }

  override get pendingSignalsSharedAcrossProcesses(): boolean {
    return true;
  }

  override async setSignalRun(args: { threadId: string; runId: string }) {
    await this.beforeSetSignalRun?.(args.runId);
    return super.setSignalRun(args);
  }

  override async claimPendingSignals(args: { threadId: string; runId: string; consumedIds: string[] }) {
    await this.beforeClaim?.(args.runId);
    return super.claimPendingSignals(args);
  }
}

/** The shared memory storage, recording the ids of every insert and every cancel of pending signals that reached it. */
class RecordingSharedMemory extends SharedMemory {
  readonly enqueued: string[] = [];
  readonly cancelled: string[] = [];

  override async enqueuePendingSignal(args: Parameters<InMemoryMemory['enqueuePendingSignal']>[0]) {
    this.enqueued.push(args.message.id);
    return super.enqueuePendingSignal(args);
  }

  override async cancelPendingSignals(args: { threadId: string; ids: string[] }) {
    this.cancelled.push(...args.ids);
    return super.cancelPendingSignals(args);
  }
}

/** A replica's pubsub client: its own subscribers, the replicas' shared events and lease table. */
class ReplicaPubSub extends EventEmitterPubSub {
  /** Set to hold this replica's next acquire of `key` until the test releases it. */
  held?: { key: string; requested: ReturnType<typeof gate>; release: ReturnType<typeof gate> };

  constructor(
    events: EventEmitter,
    private leases: EventEmitterPubSub,
  ) {
    super(events);
  }

  override async acquireLease(key: string, owner: string, ttlMs: number) {
    const held = this.held;
    if (held?.key === key) {
      this.held = undefined;
      held.requested.release();
      await held.release.promise;
    }
    return this.leases.acquireLease(key, owner, ttlMs);
  }
  override getLeaseOwner(key: string) {
    return this.leases.getLeaseOwner(key);
  }
  override async releaseLease(key: string, owner: string) {
    await this.leases.releaseLease(key, owner);
    if (this.releaseOf?.key === key) this.releaseOf.released.release();
  }
  override renewLease(key: string, owner: string, ttlMs: number) {
    return this.leases.renewLease(key, owner, ttlMs);
  }
  override async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    const held = this.heldTransfer;
    if (held?.key === key) {
      this.heldTransfer = undefined;
      held.requested.release();
      await held.release.promise;
      const transferred = await this.leases.transferLease(key, fromOwner, toOwner, ttlMs);
      held.answered.release();
      return transferred;
    }
    return this.leases.transferLease(key, fromOwner, toOwner, ttlMs);
  }

  /** Set to hold this replica's next transfer of `key` until the test releases it; `answered` once it returned. */
  heldTransfer?: {
    key: string;
    requested: ReturnType<typeof gate>;
    release: ReturnType<typeof gate>;
    answered: ReturnType<typeof gate>;
  };
  /** Released once this replica released a lease of `key`. */
  releaseOf?: { key: string; released: ReturnType<typeof gate> };
  /** Signals this replica forwarded to a run: the run and the signal id. */
  readonly forwarded: Array<{ runId: string; signalId: string }> = [];
  /** Run ids this replica published a `run-failed` event for. */
  readonly failedRunIds: string[] = [];
  /** Set to hold this replica's announcement that `runId` registered until the test releases it. */
  heldRegistration?: { runId: string; reached: ReturnType<typeof gate>; release: ReturnType<typeof gate> };
  /** Released once this replica unsubscribed from `topic`. */
  unsubscribedFrom?: { topic: string; done: ReturnType<typeof gate> };

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    const data = event.data as { type?: string; runId?: string; signal?: { id: string } } | undefined;
    if (data?.type === 'signal-enqueued' && data.runId && data.signal) {
      this.forwarded.push({ runId: data.runId, signalId: data.signal.id });
    }
    if (data?.type === 'run-failed' && data.runId) this.failedRunIds.push(data.runId);
    const held = this.heldRegistration;
    if (data?.type === 'run-registered' && held?.runId === data.runId) {
      this.heldRegistration = undefined;
      held.reached.release();
      await held.release.promise;
    }
    return super.publish(topic, event, options);
  }

  override async unsubscribe(topic: string, cb: Parameters<EventEmitterPubSub['unsubscribe']>[1]) {
    await super.unsubscribe(topic, cb);
    if (this.unsubscribedFrom?.topic === topic) this.unsubscribedFrom.done.release();
  }
}

function textOf(prompt: unknown): string {
  return JSON.stringify(prompt);
}

/** How many times `text` occurs in a model prompt. */
function occurrences(prompt: unknown, text: string): number {
  return textOf(prompt).split(text).length - 1;
}

/** The error chunks of a run's stream, once it ended. */
async function errorsOf(stream: Promise<{ fullStream: AsyncIterable<unknown> }>) {
  const errors: unknown[] = [];
  for await (const chunk of (await stream).fullStream) {
    if ((chunk as { type?: string }).type === 'error') errors.push(chunk);
  }
  return errors;
}

/**
 * The end-of-run check of the replica whose run left `signalId` lost the thread to `winnerRunId` and did nothing with
 * the row: no forward, no follow-up reported as failed, the row neither deleted nor inserted again. Its only inserts
 * are the send's, refused for the closed run, then stored for the thread's next run.
 */
function expectLeftInStore(
  holder: { pubsub: ReplicaPubSub },
  memoryStore: RecordingSharedMemory,
  signalId: string,
  winnerRunId: string,
) {
  expect(holder.pubsub.forwarded.filter(forward => forward.runId === winnerRunId)).toEqual([]);
  expect(holder.pubsub.failedRunIds).toEqual([]);
  expect(memoryStore.cancelled).toEqual([]);
  expect(memoryStore.enqueued.filter(id => id === signalId)).toHaveLength(2);
}

const AGENT_ID = 'replicated-agent';
const BARRIER = 'BARRIER_QUEUED_AFTER_THE_RUN';

/**
 * Replicas of one deployment. `holder` runs the thread's run: its first model
 * call asks for a tool that waits for the test, later calls answer with text.
 */
function replicas(storage: InMemoryStore) {
  const events = new EventEmitter();
  const leases = new EventEmitterPubSub();
  const scope = { resourceId: `resource-${crypto.randomUUID()}`, threadId: `thread-${crypto.randomUUID()}` };
  const leaseKey = [scope.resourceId, scope.threadId].join('\u0000');
  const prompts: unknown[] = [];
  const toolReached = gate();
  const toolGate = gate();
  const barrierReached = gate();
  let heldCall: { call: number; reached: ReturnType<typeof gate>; release: ReturnType<typeof gate> } | undefined;
  /** Holds the model call numbered `call`, counted from 1, until the test releases it. */
  const holdCall = (call: number) => {
    heldCall = { call, reached: gate(), release: gate() };
    return heldCall;
  };
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      const call = prompts.length;
      if (textOf(prompt).includes(BARRIER)) barrierReached.release();
      const held = heldCall?.call === call ? heldCall : undefined;
      if (held) {
        heldCall = undefined;
        held.reached.release();
        await held.release.promise;
      }
      return {
        warnings: [],
        stream: convertArrayToReadableStream(
          call === 1
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'tool-call', toolCallId: 'call-wait', toolName: 'wait', input: '{}' },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: `text-${call}` },
                { type: 'text-delta', id: `text-${call}`, delta: `answer ${call}` },
                { type: 'text-end', id: `text-${call}` },
                { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
              ],
        ),
      };
    },
  });
  const wait = createTool({
    id: 'wait',
    description: 'Waits for the test',
    inputSchema: z.object({}),
    execute: async () => {
      toolReached.release();
      await toolGate.promise;
      return 'waited';
    },
  });

  type Memory = MastraMemory | ((args: { requestContext: RequestContext }) => MastraMemory);
  const replica = ({
    memory,
    evented = true,
    workers = true,
  }: {
    memory: Memory;
    evented?: boolean;
    workers?: boolean;
  }) => {
    const pubsub = new ReplicaPubSub(events, leases);
    const base = new Agent({ id: AGENT_ID, name: AGENT_ID, instructions: 'Test', model, memory, tools: { wait } });
    const agent = evented ? createEventedAgent({ agent: base, pubsub }) : base;
    const mastra = new Mastra({
      agents: { [AGENT_ID]: agent },
      storage,
      pubsub,
      logger: false,
      ...(workers ? {} : { workers: false as const }),
    });
    return { agent: mastra.getAgent(AGENT_ID), pubsub };
  };

  /** Starts the holder's run and waits until its tool holds it, past its first model request. */
  const startRun = async (holder: ReturnType<typeof replica>, requestContext?: RequestContext) => {
    const runId = `held-run-${crypto.randomUUID()}`;
    const stream = await holder.agent.stream('Start', {
      runId,
      memory: { thread: scope.threadId, resource: scope.resourceId },
      maxSteps: 4,
      ...(requestContext ? { requestContext } : {}),
    });
    const done = (async () => {
      for await (const chunk of stream.fullStream) {
        if (chunk.type === 'error') throw (chunk as { payload?: { error?: unknown } }).payload?.error;
      }
    })();
    await toolReached.promise;
    return { runId, done };
  };

  /** Resolves once the holder took each of `signalIds` for its run. */
  const admittedBy = async (holder: ReturnType<typeof replica>, signalIds: () => string[]) => {
    const admitted = new Set<string>();
    const all = gate();
    await holder.pubsub.subscribe(agentThreadStreamTopic(scope.resourceId, scope.threadId), event => {
      const data = event.data as { type?: string; signalId?: string } | undefined;
      if (data?.type !== 'user-message-admitted' || !data.signalId) return;
      admitted.add(data.signalId);
      const ids = signalIds();
      if (ids.length && ids.every(id => admitted.has(id))) all.release();
    });
    return all.promise;
  };

  /**
   * `sender` sends a wake to the thread it believes idle, so it reserves the thread for a run of its own, and a
   * second message joins that reservation before it asks for the lease. The lease belongs to the holder's run.
   */
  const sendToLosingReservation = async (sender: ReturnType<typeof replica>, holder: ReturnType<typeof replica>) => {
    sender.pubsub.held = { key: leaseKey, requested: gate(), release: gate() };
    const { requested, release } = sender.pubsub.held;
    let ids: string[] = [];
    const admitted = admittedBy(holder, () => ids);
    const wake = sender.agent.sendSignal(
      { type: 'user-message', contents: 'WAKE_TO_A_LOSING_RESERVATION' },
      { ...scope, ifIdle: { behavior: 'wake' } },
    );
    await requested.promise;
    const joined = sender.agent.sendSignal({ type: 'user-message', contents: 'JOINED_A_LOSING_RESERVATION' }, scope);
    ids = [wake.signal.id, joined.signal.id];
    release.release();
    return { wake, joined, admitted };
  };

  /**
   * Queues a message behind the holder's run and waits for its model call. Queued messages start after every
   * follow-up turn the run left, so once this returns no follow-up turn of the run is still to come.
   */
  const afterFollowUps = async (holder: ReturnType<typeof replica>) => {
    const barrier = holder.agent.queueMessage(BARRIER, scope);
    await barrier.accepted;
    return barrierReached.promise;
  };

  /** The holder's model calls, without the barrier's. */
  const runPrompts = () => prompts.filter(prompt => !textOf(prompt).includes(BARRIER));

  return {
    scope,
    leaseKey,
    prompts,
    toolGate,
    holdCall,
    replica,
    startRun,
    admittedBy,
    sendToLosingReservation,
    afterFollowUps,
    runPrompts,
  };
}

describe('a reservation that loses the thread to a run on another replica', () => {
  itOnLease.each([
    ['keeps its signals in the same memory storage', true],
    // The default engine keeps a run's signals in the process that runs it.
    ['keeps its signals in its own process', false],
  ] as const)(
    'delivers a signal that joined the reservation to the model request after the running tool when that run %s',
    async (_case, evented) => {
      const storage = new InMemoryStore();
      const memoryStore = new SharedMemory();
      storage.stores.memory = memoryStore;
      const { scope, toolGate, replica, startRun, sendToLosingReservation, afterFollowUps, runPrompts } =
        replicas(storage);
      const holder = replica({ memory: new MockMemory({ storage }), evented });
      const { runId, done } = await startRun(holder);
      // Never saw the run start, so it believes the thread idle.
      const sender = replica({ memory: new MockMemory({ storage }), workers: false });
      const { wake, joined, admitted } = await sendToLosingReservation(sender, holder);
      await expect(wake.accepted).resolves.toEqual({ action: 'deliver', runId });
      await expect(joined.accepted).resolves.toEqual({ action: 'deliver', runId });
      await admitted;
      const followUpsDone = afterFollowUps(holder);
      toolGate.release();
      await done;
      await followUpsDone;

      // The run's model request after the tool has both, once each, and no turn of their own follows.
      const prompts = runPrompts();
      expect(prompts).toHaveLength(2);
      expect(occurrences(prompts[0], 'A_LOSING_RESERVATION')).toBe(0);
      expect(occurrences(prompts[1], 'WAKE_TO_A_LOSING_RESERVATION')).toBe(1);
      expect(occurrences(prompts[1], 'JOINED_A_LOSING_RESERVATION')).toBe(1);
      const saved = (await memoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages;
      expect(saved.filter(message => message.id === wake.signal.id)).toHaveLength(1);
      expect(saved.filter(message => message.id === joined.signal.id)).toHaveLength(1);
      expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
      // Nothing is left hidden for any run: a claim by the thread's next signal run returns nothing.
      await memoryStore.setSignalRun({ threadId: scope.threadId, runId: 'next-run' });
      expect(
        await memoryStore.claimPendingSignals({ threadId: scope.threadId, runId: 'next-run', consumedIds: [] }),
      ).toEqual([]);
    },
  );
});

describe('an agent whose memory is a function of the request context', () => {
  it("forwards a signal from a replica without the run's context, which stores it in the run's memory", async () => {
    const { scope, prompts, toolGate, replica, startRun, admittedBy } = replicas(new InMemoryStore());
    const tenantStorage = new InMemoryStore();
    const tenantMemoryStore = new SharedMemory();
    tenantStorage.stores.memory = tenantMemoryStore;
    const defaultStorage = new InMemoryStore();
    const defaultMemoryStore = new SharedMemory();
    defaultStorage.stores.memory = defaultMemoryStore;
    const tenantMemory = new MockMemory({ storage: tenantStorage });
    const defaultMemory = new MockMemory({ storage: defaultStorage });
    const memoryFor = (calls: { count: number }) => {
      return ({ requestContext }: { requestContext: RequestContext }) => {
        calls.count++;
        return requestContext.get('tenant') === 'tenant-a' ? tenantMemory : defaultMemory;
      };
    };
    const holder = replica({ memory: memoryFor({ count: 0 }) });
    const senderCalls = { count: 0 };
    const sender = replica({ memory: memoryFor(senderCalls), workers: false });
    // The sender watches the thread, so it knows a run of the agent holds it.
    const observer = await sender.agent.subscribeToThread(scope);
    const observedRun = observer.stream[Symbol.asyncIterator]().next();
    const { runId, done } = await startRun(holder, new RequestContext([['tenant', 'tenant-a']]));
    await observedRun;

    const callsBeforeSend = senderCalls.count;
    let ids: string[] = [];
    const admitted = admittedBy(holder, () => ids);
    const sent = sender.agent.sendSignal({ type: 'user-message', contents: 'SENT_WITHOUT_THE_CONTEXT' }, scope);
    ids = [sent.signal.id];
    const answer = await sent.accepted.catch((error: unknown) => error);
    expect(senderCalls.count).toBe(callsBeforeSend);
    expect(answer).toEqual({ action: 'deliver', runId });
    await admitted;
    toolGate.release();
    await done;
    observer.unsubscribe();

    expect(occurrences(prompts[1], 'SENT_WITHOUT_THE_CONTEXT')).toBe(1);
    const saved = (await tenantMemoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages;
    expect(saved.filter(message => message.id === sent.signal.id)).toHaveLength(1);
    expect(await tenantMemoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    expect(await defaultMemoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    expect(
      (await defaultMemoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages.filter(
        message => message.id === sent.signal.id,
      ),
    ).toEqual([]);
  });
});

describe('a cancel from a replica that does not hold the run', () => {
  it('lists the cancelled id when the memory is a fixed instance, and the run never receives the signal', async () => {
    const storage = new InMemoryStore();
    const memoryStore = new SharedMemory();
    storage.stores.memory = memoryStore;
    const { scope, prompts, toolGate, replica, startRun } = replicas(storage);
    const holder = replica({ memory: new MockMemory({ storage }) });
    const canceller = replica({ memory: new MockMemory({ storage }), workers: false });
    // The canceller watches the thread, so it knows the run keeps its signals in the shared store.
    const observer = await canceller.agent.subscribeToThread(scope);
    const observedRun = observer.stream[Symbol.asyncIterator]().next();
    const { runId, done } = await startRun(holder);
    await observedRun;
    const sent = holder.agent.sendSignal({ type: 'user-message', contents: 'CANCELLED_FROM_ANOTHER_REPLICA' }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId });

    await expect(canceller.agent.cancelQueuedMessages({ ...scope, signalIds: [sent.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [sent.signal.id],
    });
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    toolGate.release();
    await done;
    observer.unsubscribe();

    expect(prompts).toHaveLength(2);
    expect(prompts.some(prompt => occurrences(prompt, 'CANCELLED_FROM_ANOTHER_REPLICA') > 0)).toBe(false);
    const saved = (await memoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages;
    expect(saved.some(message => message.id === sent.signal.id)).toBe(false);
  });

  it('leaves the row to the replica holding the run when the memory is a function of the request context', async () => {
    const { scope, prompts, toolGate, replica, startRun, admittedBy } = replicas(new InMemoryStore());
    const tenantStorage = new InMemoryStore();
    const tenantMemoryStore = new SharedMemory();
    tenantStorage.stores.memory = tenantMemoryStore;
    const tenantMemory = new MockMemory({ storage: tenantStorage });
    const holder = replica({ memory: () => tenantMemory });
    const cancellerCalls = { count: 0 };
    const canceller = replica({
      memory: () => {
        cancellerCalls.count++;
        return tenantMemory;
      },
      workers: false,
    });
    const { runId, done } = await startRun(holder, new RequestContext([['tenant', 'tenant-a']]));
    const sent = holder.agent.sendSignal({ type: 'user-message', contents: 'CANCELLED_WITHOUT_THE_CONTEXT' }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId });

    const callsBeforeCancel = cancellerCalls.count;
    // Nothing this replica holds or can resolve has the signal.
    await expect(canceller.agent.cancelQueuedMessages({ ...scope, signalIds: [sent.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [],
    });
    expect(cancellerCalls.count).toBe(callsBeforeCancel);
    // The holder handles the thread's events in order: once it admitted a signal sent after the cancel, the
    // cancel reached its store before that signal's insert.
    let ids: string[] = [];
    const admitted = admittedBy(holder, () => ids);
    const after = canceller.agent.sendSignal({ type: 'user-message', contents: 'SENT_AFTER_THE_CANCEL' }, scope);
    ids = [after.signal.id];
    await expect(after.accepted).resolves.toEqual({ action: 'deliver', runId });
    await admitted;
    // Only the send asked, once and with the context the turn it may start would get: whether that turn needs the lease.
    expect(cancellerCalls.count).toBe(callsBeforeCancel + 1);
    expect((await tenantMemoryStore.listPendingSignals({ threadId: scope.threadId })).map(row => row.id)).toEqual([
      after.signal.id,
    ]);
    toolGate.release();
    await done;

    expect(prompts.some(prompt => occurrences(prompt, 'CANCELLED_WITHOUT_THE_CONTEXT') > 0)).toBe(false);
    expect(occurrences(prompts[1], 'SENT_AFTER_THE_CANCEL')).toBe(1);
    const saved = (await tenantMemoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages;
    expect(saved.some(message => message.id === sent.signal.id)).toBe(false);
  });
});

describe('a signal a replica that does not hold the run stores itself', () => {
  it('is stored once and reaches the run once: the replica holding the run does not store it again', async () => {
    const storage = new InMemoryStore();
    const memoryStore = new RecordingSharedMemory();
    storage.stores.memory = memoryStore;
    const { scope, prompts, toolGate, replica, startRun, admittedBy } = replicas(storage);
    const holder = replica({ memory: new MockMemory({ storage }) });
    const sender = replica({ memory: new MockMemory({ storage }), workers: false });
    // The sender watches the thread, so it knows the run keeps its signals in the shared store.
    const observer = await sender.agent.subscribeToThread(scope);
    const observedRun = observer.stream[Symbol.asyncIterator]().next();
    const { runId, done } = await startRun(holder);
    await observedRun;

    let ids: string[] = [];
    const admitted = admittedBy(holder, () => ids);
    const sent = sender.agent.sendSignal({ type: 'user-message', contents: 'STORED_BY_THE_SENDER' }, scope);
    ids = [sent.signal.id];
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId });
    // The sender's own insert committed before it answered.
    expect(memoryStore.enqueued.filter(id => id === sent.signal.id)).toHaveLength(1);
    // The holder admits the signal after handling the sender's event, and stores nothing for it.
    await admitted;
    expect(memoryStore.enqueued.filter(id => id === sent.signal.id)).toHaveLength(1);
    toolGate.release();
    await done;
    observer.unsubscribe();

    expect(occurrences(prompts[1], 'STORED_BY_THE_SENDER')).toBe(1);
    const saved = (await memoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages;
    expect(saved.filter(message => message.id === sent.signal.id)).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });
});

describe('the end of a run whose thread a run of another replica took', () => {
  it('leaves a signal it left pending for that run when the memory is a function of the request context, and the run receives it once', async () => {
    const storage = new InMemoryStore();
    const memoryStore = new RecordingSharedMemory();
    storage.stores.memory = memoryStore;
    const { scope, leaseKey, prompts, toolGate, replica, startRun } = replicas(storage);
    const memory = new MockMemory({ storage });
    const holder = replica({ memory: () => memory });
    // Runs no workers: the replicas share one emitter without competing consumers, and the in-memory workflows store
    // has no step guards, so two replicas running workers would both execute each step.
    const winner = replica({ memory: () => memory, workers: false });
    // The holder watches the thread, so it learns that the winning run keeps its signals in storage.
    const observer = await holder.agent.subscribeToThread(scope);
    const observed = observer.stream[Symbol.asyncIterator]();
    const { runId, done } = await startRun(holder);
    // The executing process closed the run before this send was stored, so it is left for the thread's next run.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId, consumedIds: [] });
    const left = holder.agent.sendSignal({ type: 'user-message', contents: 'LEFT_FOR_THE_WINNER' }, scope);
    await expect(left.accepted).resolves.toEqual({ action: 'deliver', runId });

    // The run's end-of-run check waits to take the lease over until the other replica's run holds the thread.
    const transfer = { key: leaseKey, requested: gate(), release: gate(), answered: gate() };
    const release = { key: leaseKey, released: gate() };
    holder.pubsub.heldTransfer = transfer;
    holder.pubsub.releaseOf = release;
    toolGate.release();
    await done;
    await transfer.requested.promise;
    await release.released.promise;
    // The winning run's claims wait until the holder's check ended: the holder then drops its subscription to the
    // thread, which only the check still used once the test's observer is gone.
    const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
    const checkEnded = { topic, done: gate() };
    const winnerRunId = `winner-run-${crypto.randomUUID()}`;
    memoryStore.beforeClaim = async claiming => {
      if (claiming === winnerRunId) await checkEnded.done.promise;
    };
    const winning = winner.agent.stream('Second', {
      runId: winnerRunId,
      memory: { thread: scope.threadId, resource: scope.resourceId },
      maxSteps: 4,
    });
    // The holder saw the winning run register.
    for (let chunk = await observed.next(); !chunk.done; chunk = await observed.next()) {
      if ((chunk.value as { runId?: string }).runId === winnerRunId) break;
    }
    const observerGone = { topic, done: gate() };
    holder.pubsub.unsubscribedFrom = observerGone;
    observer.unsubscribe();
    await observerGone.done.promise;
    holder.pubsub.unsubscribedFrom = checkEnded;
    transfer.release.release();
    expect(await errorsOf(winning)).toEqual([]);

    expectLeftInStore(holder, memoryStore, left.signal.id, winnerRunId);
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[1], 'LEFT_FOR_THE_WINNER')).toBe(0);
    expect(occurrences(prompts[2], 'LEFT_FOR_THE_WINNER')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('leaves a signal it left pending for that run when the memory is a fixed instance on the same store, and the run receives it once', async () => {
    const storage = new InMemoryStore();
    const memoryStore = new RecordingSharedMemory();
    storage.stores.memory = memoryStore;
    const { scope, leaseKey, prompts, toolGate, replica, startRun } = replicas(storage);
    const memory = new MockMemory({ storage });
    const holder = replica({ memory });
    // Runs no workers: the replicas share one emitter without competing consumers, and the in-memory workflows store
    // has no step guards, so two replicas running workers would both execute each step.
    const winner = replica({ memory, workers: false });
    // The holder watches the thread, so it learns that the winning run keeps its signals in storage.
    const observer = await holder.agent.subscribeToThread(scope);
    const observed = observer.stream[Symbol.asyncIterator]();
    const { runId, done } = await startRun(holder);
    // The executing process closed the run before this send was stored, so it is left for the thread's next run.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId, consumedIds: [] });
    const left = holder.agent.sendSignal({ type: 'user-message', contents: 'LEFT_FOR_THE_WINNER' }, scope);
    await expect(left.accepted).resolves.toEqual({ action: 'deliver', runId });

    // The run's end-of-run check waits to take the lease over until the other replica's run holds the thread.
    const transfer = { key: leaseKey, requested: gate(), release: gate(), answered: gate() };
    const release = { key: leaseKey, released: gate() };
    holder.pubsub.heldTransfer = transfer;
    holder.pubsub.releaseOf = release;
    toolGate.release();
    await done;
    await transfer.requested.promise;
    await release.released.promise;
    // The winning run's claims wait until the holder's check ended: the holder then drops its subscription to the
    // thread, which only the check still used once the test's observer is gone.
    const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
    const checkEnded = { topic, done: gate() };
    const winnerRunId = `winner-run-${crypto.randomUUID()}`;
    memoryStore.beforeClaim = async claiming => {
      if (claiming === winnerRunId) await checkEnded.done.promise;
    };
    const winning = winner.agent.stream('Second', {
      runId: winnerRunId,
      memory: { thread: scope.threadId, resource: scope.resourceId },
      maxSteps: 4,
    });
    // The holder saw the winning run register.
    for (let chunk = await observed.next(); !chunk.done; chunk = await observed.next()) {
      if ((chunk.value as { runId?: string }).runId === winnerRunId) break;
    }
    const observerGone = { topic, done: gate() };
    holder.pubsub.unsubscribedFrom = observerGone;
    observer.unsubscribe();
    await observerGone.done.promise;
    holder.pubsub.unsubscribedFrom = checkEnded;
    transfer.release.release();
    expect(await errorsOf(winning)).toEqual([]);

    expectLeftInStore(holder, memoryStore, left.signal.id, winnerRunId);
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[1], 'LEFT_FOR_THE_WINNER')).toBe(0);
    expect(occurrences(prompts[2], 'LEFT_FOR_THE_WINNER')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('leaves a signal it left pending for a run it has not seen announce itself, on the same store, and the run receives it once', async () => {
    const storage = new InMemoryStore();
    const memoryStore = new RecordingSharedMemory();
    storage.stores.memory = memoryStore;
    const { scope, leaseKey, prompts, toolGate, replica, startRun } = replicas(storage);
    const memory = new MockMemory({ storage });
    const holder = replica({ memory });
    // Runs no workers: the replicas share one emitter without competing consumers, and the in-memory workflows store
    // has no step guards, so two replicas running workers would both execute each step.
    const winner = replica({ memory, workers: false });
    const { runId, done } = await startRun(holder);
    // The executing process closed the run before this send was stored, so it is left for the thread's next run.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId, consumedIds: [] });
    const left = holder.agent.sendSignal({ type: 'user-message', contents: 'LEFT_FOR_THE_WINNER' }, scope);
    await expect(left.accepted).resolves.toEqual({ action: 'deliver', runId });

    // The run's end-of-run check waits to take the lease over until the other replica's run holds the thread.
    const transfer = { key: leaseKey, requested: gate(), release: gate(), answered: gate() };
    const release = { key: leaseKey, released: gate() };
    holder.pubsub.heldTransfer = transfer;
    holder.pubsub.releaseOf = release;
    toolGate.release();
    await done;
    await transfer.requested.promise;
    await release.released.promise;

    const winnerRunId = `winner-run-${crypto.randomUUID()}`;
    // The winning run claims only after the holder's check lost the lease to it.
    memoryStore.beforeClaim = async claiming => {
      if (claiming === winnerRunId) await transfer.answered.promise;
    };
    // The winning run holds the lease and the thread's marker, and its announcement waits, so the holder's check
    // decides without knowing that the run keeps its signals in this store.
    const registration = { runId: winnerRunId, reached: gate(), release: gate() };
    winner.pubsub.heldRegistration = registration;
    const winning = winner.agent.stream('Second', {
      runId: winnerRunId,
      memory: { thread: scope.threadId, resource: scope.resourceId },
      maxSteps: 4,
    });
    await registration.reached.promise;
    transfer.release.release();
    await transfer.answered.promise;
    registration.release.release();
    expect(await errorsOf(winning)).toEqual([]);

    expectLeftInStore(holder, memoryStore, left.signal.id, winnerRunId);
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[1], 'LEFT_FOR_THE_WINNER')).toBe(0);
    expect(occurrences(prompts[2], 'LEFT_FOR_THE_WINNER')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  itOnLease(
    "leaves a signal it left pending when the winning run keeps its signals in its own process, for the thread's next run that reads the store",
    async () => {
      const storage = new InMemoryStore();
      const memoryStore = new RecordingSharedMemory();
      storage.stores.memory = memoryStore;
      const { scope, leaseKey, prompts, toolGate, replica, startRun, holdCall } = replicas(storage);
      const memory = new MockMemory({ storage });
      const holder = replica({ memory });
      // The default engine keeps a run's signals in the process that runs it, and never reads them from storage.
      const winner = replica({ memory, evented: false, workers: false });
      const { runId, done } = await startRun(holder);
      // The executing process closed the run before this send was stored, so it is left for the thread's next run.
      await memoryStore.closeSignalRun({ threadId: scope.threadId, runId, consumedIds: [] });
      const left = holder.agent.sendSignal({ type: 'user-message', contents: 'LEFT_FOR_THE_WINNER' }, scope);
      await expect(left.accepted).resolves.toEqual({ action: 'deliver', runId });

      // The run's end-of-run check waits to take the lease over until the other replica's run holds the thread.
      const transfer = { key: leaseKey, requested: gate(), release: gate(), answered: gate() };
      const release = { key: leaseKey, released: gate() };
      holder.pubsub.heldTransfer = transfer;
      holder.pubsub.releaseOf = release;
      toolGate.release();
      await done;
      await transfer.requested.promise;
      await release.released.promise;

      // The winning run holds the thread in its model call until the holder's check lost the lease to it.
      const winnerCall = holdCall(3);
      const winnerRunId = `winner-run-${crypto.randomUUID()}`;
      const winning = winner.agent.stream('Second', {
        runId: winnerRunId,
        memory: { thread: scope.threadId, resource: scope.resourceId },
        maxSteps: 4,
      });
      await winnerCall.reached.promise;
      transfer.release.release();
      await transfer.answered.promise;
      winnerCall.release.release();
      expect(await errorsOf(winning)).toEqual([]);

      expect((await memoryStore.listPendingSignals({ threadId: scope.threadId })).map(row => row.id)).toEqual([
        left.signal.id,
      ]);
      const next = await holder.agent.stream('Third', {
        runId: `next-run-${crypto.randomUUID()}`,
        memory: { thread: scope.threadId, resource: scope.resourceId },
        maxSteps: 4,
      });
      expect(await errorsOf(Promise.resolve(next))).toEqual([]);

      expectLeftInStore(holder, memoryStore, left.signal.id, winnerRunId);
      expect(prompts).toHaveLength(4);
      expect(prompts.slice(0, 3).some(prompt => occurrences(prompt, 'LEFT_FOR_THE_WINNER') > 0)).toBe(false);
      expect(occurrences(prompts[3], 'LEFT_FOR_THE_WINNER')).toBe(1);
      expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    },
  );
});

describe('two messages queued behind one run through different replicas', () => {
  // Each replica keeps the message queued through it in its own process. When the run ends, the replica that takes
  // the thread starts the next turn with its own message, and the other replica forwards its message to that turn
  // while the turn is only reserved, so it joins the turn's first model request. (COR-1723)
  it.each([
    ['first', 'holder'],
    ['second', 'peer'],
  ] as const)(
    'reach the model and the thread in the order they were sent when the replica of the %s message starts the next turn',
    async (_message, starter) => {
      const storage = new InMemoryStore();
      const memoryStore = new SharedMemory();
      storage.stores.memory = memoryStore;
      const { scope, leaseKey, prompts, toolGate, replica, startRun, admittedBy } = replicas(storage);
      const memory = new MockMemory({ storage });
      const holder = replica({ memory: () => memory });
      // Runs no workers: the replicas share one emitter without competing consumers, and the in-memory workflows store
      // has no step guards, so two replicas running workers would both execute each step.
      const peer = replica({ memory: () => memory, workers: false });
      // The peer watches the thread, as a session open on it does, so it knows a run holds the thread.
      const observer = await peer.agent.subscribeToThread(scope);
      const observed = observer.stream[Symbol.asyncIterator]();
      const observedRun = observed.next();
      const { done } = await startRun(holder);
      await observedRun;

      const first = holder.agent.queueMessage('QUEUED_FIRST_THROUGH_THE_HOLDER', scope);
      const firstAccepted = await first.accepted;
      // Send order is read from the time each message was accepted, and two accepted in one millisecond keep the
      // order they arrive in.
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(first.signal.acceptedAt!.getTime()));
      const second = peer.agent.queueMessage('QUEUED_SECOND_THROUGH_THE_PEER', scope);
      const secondAccepted = await second.accepted;
      expect(firstAccepted).toMatchObject({ action: 'deliver' });
      expect(secondAccepted).toMatchObject({ action: 'deliver' });

      const [winner, loser] = starter === 'holder' ? [holder, peer] : [peer, holder];
      const losing = starter === 'holder' ? second : first;
      const nextRunId = (starter === 'holder' ? firstAccepted : secondAccepted).runId!;
      // The losing replica asks for the thread only after the winning turn holds it. The winning turn waits before
      // it is named the thread's signal run, so it is still only reserved when the forwarded message arrives.
      const transfer = { key: leaseKey, requested: gate(), release: gate(), answered: gate() };
      loser.pubsub.heldTransfer = transfer;
      const reserved = gate();
      const named = gate();
      memoryStore.beforeSetSignalRun = async runId => {
        if (runId !== nextRunId) return;
        memoryStore.beforeSetSignalRun = undefined;
        reserved.release();
        await named.promise;
      };
      const forwarded = admittedBy(winner, () => [losing.signal.id]);
      toolGate.release();
      await done;
      await transfer.requested.promise;
      await reserved.promise;
      transfer.release.release();
      await forwarded;
      named.release();
      for (let chunk = await observed.next(); !chunk.done; chunk = await observed.next()) {
        const value = chunk.value as { type?: string; runId?: string };
        if (value.type === 'finish' && value.runId === nextRunId) break;
      }
      observer.unsubscribe();

      // One turn answers both, and it reads them in the order they were sent.
      expect(prompts).toHaveLength(3);
      const turn = textOf(prompts[2]);
      expect(occurrences(prompts[2], 'QUEUED_FIRST_THROUGH_THE_HOLDER')).toBe(1);
      expect(occurrences(prompts[2], 'QUEUED_SECOND_THROUGH_THE_PEER')).toBe(1);
      expect(turn.indexOf('QUEUED_FIRST_THROUGH_THE_HOLDER')).toBeLessThan(
        turn.indexOf('QUEUED_SECOND_THROUGH_THE_PEER'),
      );
      const saved = (
        await memoryStore.listMessages({
          threadId: scope.threadId,
          perPage: false,
          orderBy: { field: 'createdAt', direction: 'ASC' },
        })
      ).messages.map(message => message.id);
      expect(saved.filter(id => id === first.signal.id || id === second.signal.id)).toEqual([
        first.signal.id,
        second.signal.id,
      ]);
      expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    },
  );
});
