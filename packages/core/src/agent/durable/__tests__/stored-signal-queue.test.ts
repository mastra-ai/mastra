/**
 * Signals sent to a running evented agent whose memory storage keeps pending
 * signals: the sender stores them as pending rows of the thread, the run's
 * drain points claim them, and what a run never took becomes the thread's
 * next turn.
 */
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Memory } from '../../../../../memory/src';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event, EventCallback, SubscribeOptions } from '../../../events/types';
import { Mastra } from '../../../mastra';
import type { MastraMemory } from '../../../memory/memory';
import { MockMemory } from '../../../memory/mock';
import type { MastraDBMessage } from '../../../memory/types';
import type { Processor } from '../../../processors';
import { MASTRA_INHERITED_MEMORY_KEY, RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import type { PendingSignalEnqueueResult } from '../../../storage/domains/memory/base';
import { InMemoryMemory } from '../../../storage/domains/memory/inmemory';
import { createTool } from '../../../tools';
import { warnUnsharedAgentSignals } from '../../../workflows/evented/setup-warning';
import { Agent } from '../../agent';
import {
  AGENT_LEASE_RENEW_INTERVAL_MS as AGENT_THREAD_LEASE_RENEW_INTERVAL_MS,
  AGENT_LEASE_TTL_MS as AGENT_THREAD_LEASE_TTL_MS,
} from '../../run-ownership';
import { createSignal } from '../../signals';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../../thread-stream-runtime';
import { agentThreadStreamTopic, agentThreadStreamTopicForKey } from '../../thread-stream-topic';
import { createEventedAgent } from '../create-evented-agent';
import { globalRunRegistry } from '../run-registry';
import { closeStoredSignalRun, storedSignalDrain } from '../stored-signal-drain';
import type { RunRegistryEntry } from '../types';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => (release = resolve));
  return { promise, release };
}

type SignalsCall =
  | { op: 'enqueue'; id: string; toRunId?: string }
  | { op: 'claim'; runId: string; ids: string[] }
  | { op: 'close'; runId: string; consumedIds: string[] }
  | { op: 'cancel'; ids: string[] };

/**
 * The in-memory memory storage, recording every pending-signal call that
 * reached it, in order. The hooks let a test hold a call, run a send at a
 * chosen drain point, or make a call fail after its write, as a store that
 * drops its connection mid-call does.
 */
class ObservedMemory extends InMemoryMemory {
  readonly calls: SignalsCall[] = [];
  /** Runs before each insert reaches the store. */
  beforeEnqueue?: (message: MastraDBMessage, toRunId?: string) => Promise<void>;
  /** Runs after each insert committed, before its answer reaches the caller. */
  afterEnqueue?: (message: MastraDBMessage) => Promise<void>;
  /** The next insert fails before writing. */
  failNextEnqueue = false;
  /** Runs before each claim reaches the store. */
  beforeClaim?: (args: { runId: string }) => Promise<void>;
  /** The next claim that returns this id fails after claiming, as a claim whose answer was lost does. */
  failClaimOf?: string;
  /** Runs before each marker write, as preparation makes before the run starts. */
  beforeSetSignalRun?: () => Promise<void>;
  /** Runs before each list of the thread's pending rows reaches the store. */
  beforeListPending?: () => Promise<void>;

  constructor() {
    super({ db: new InMemoryDB() });
  }

  override async enqueuePendingSignal(args: {
    message: MastraDBMessage;
    toRunId?: string;
  }): Promise<PendingSignalEnqueueResult> {
    await this.beforeEnqueue?.(args.message, args.toRunId);
    if (this.failNextEnqueue) {
      this.failNextEnqueue = false;
      throw new Error('memory storage unavailable');
    }
    this.calls.push({ op: 'enqueue', id: args.message.id, ...(args.toRunId ? { toRunId: args.toRunId } : {}) });
    const written = await super.enqueuePendingSignal(args);
    await this.afterEnqueue?.(args.message);
    return written;
  }

  override async claimPendingSignals(args: { threadId: string; runId: string; consumedIds: string[] }) {
    await this.beforeClaim?.(args);
    const rows = await super.claimPendingSignals(args);
    this.calls.push({ op: 'claim', runId: args.runId, ids: rows.map(row => row.id) });
    if (this.failClaimOf && rows.some(row => row.id === this.failClaimOf)) {
      this.failClaimOf = undefined;
      throw new Error('memory storage unavailable');
    }
    return rows;
  }

  override async closeSignalRun(args: { threadId: string; runId: string; consumedIds: string[] }) {
    this.calls.push({ op: 'close', runId: args.runId, consumedIds: args.consumedIds });
    return super.closeSignalRun(args);
  }

  override async setSignalRun(args: { threadId: string; runId: string }) {
    await this.beforeSetSignalRun?.();
    return super.setSignalRun(args);
  }

  override async cancelPendingSignals(args: { threadId: string; ids: string[] }) {
    this.calls.push({ op: 'cancel', ids: args.ids });
    return super.cancelPendingSignals(args);
  }

  override async listPendingSignals(args: { threadId: string }) {
    await this.beforeListPending?.();
    return super.listPendingSignals(args);
  }

  claimsOf(id: string) {
    return this.calls.filter(
      (call): call is Extract<SignalsCall, { op: 'claim' }> => call.op === 'claim' && call.ids.includes(id),
    );
  }

  /** Claims of `runId`, counted from 1 in the order they reach the store. */
  claimsBy(runId: string) {
    return this.calls.filter(call => call.op === 'claim' && call.runId === runId).length;
  }
}

/** The recording memory storage, reporting itself shared by every process, as Postgres and a LibSQL file are. */
class SharedObservedMemory extends ObservedMemory {
  override get pendingSignalsSharedAcrossProcesses(): boolean {
    return true;
  }
}

/** Memory storage that keeps no pending signals, as stores other than Postgres, LibSQL and in-memory. */
class NoPendingSignalsMemory extends InMemoryMemory {
  override readonly supportsPendingSignals = false;

  constructor() {
    super({ db: new InMemoryDB() });
  }
}

/** A pubsub that reaches other processes and redelivers, as a broker does. Lease owners carry a generation. */
class BrokerLikePubSub extends EventEmitterPubSub {
  override get deliversAcrossProcesses(): boolean {
    return true;
  }
  override get redeliversUnacked(): boolean {
    return true;
  }
}

/**
 * A broker-like pubsub that records each delivery its subscriber acknowledged and reports each delivery its subscriber
 * failed, which a broker delivers again unless it was acknowledged.
 */
class UnackedReportingPubSub extends BrokerLikePubSub {
  onUnacked?: (event: Event) => void;
  /** Runs once a subscriber acknowledged a delivery, which it does only after handling the event. */
  onAcked?: (event: Event) => void;
  readonly acked: Event[] = [];
  readonly #wrapped = new Map<EventCallback, EventCallback>();

  override async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions): Promise<void> {
    let wrapped = this.#wrapped.get(cb);
    if (!wrapped) {
      wrapped = (event, ack, nack) => {
        const recordAck = async () => {
          this.acked.push(event);
          this.onAcked?.(event);
          await ack?.();
        };
        const result = cb(event, recordAck, nack);
        void Promise.resolve(result).catch(() => this.onUnacked?.(event));
        return result;
      };
      this.#wrapped.set(cb, wrapped);
    }
    return super.subscribe(topic, wrapped, options);
  }

  override async unsubscribe(topic: string, cb: EventCallback): Promise<void> {
    return super.unsubscribe(topic, this.#wrapped.get(cb) ?? cb);
  }
}

/**
 * A pubsub on which a run of another process, whose memory storage this process cannot resolve, takes a thread's
 * lease at the next acquire or transfer of it. Records what is published to that run and every `run-failed`.
 */
class LeaseTakenElsewherePubSub extends EventEmitterPubSub {
  readonly remoteRunId = `remote-run-${crypto.randomUUID()}`;
  /** The thread whose lease the remote run takes. */
  takeLeaseOf?: string;
  /** Signals forwarded to the remote run. */
  readonly forwarded: string[] = [];
  /** The lease key the remote run took. */
  takenKey?: string;
  /** Run ids a `run-failed` event was published for. */
  readonly failedRunIds: string[] = [];
  /** Released once an acquire of the lease the remote run took answered; a failed transfer is followed by one. */
  readonly lostLeaseAnswered = gate();

  async #take(key: string) {
    if (!this.takeLeaseOf || !key.includes(this.takeLeaseOf)) return;
    this.takeLeaseOf = undefined;
    this.takenKey = key;
    const current = await super.getLeaseOwner(key);
    if (current) await super.releaseLease(key, current);
    await super.acquireLease(key, this.remoteRunId, 60_000);
  }

  override async acquireLease(key: string, owner: string, ttlMs: number) {
    await this.#take(key);
    const answer = await super.acquireLease(key, owner, ttlMs);
    if (key === this.takenKey) this.lostLeaseAnswered.release();
    return answer;
  }

  override async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    await this.#take(key);
    return super.transferLease(key, fromOwner, toOwner, ttlMs);
  }

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    const data = event.data as { type?: string; runId?: string; signal?: { id: string } } | undefined;
    if (data?.type === 'run-failed' && data.runId) this.failedRunIds.push(data.runId);
    if (data?.type === 'signal-enqueued' && data.runId === this.remoteRunId) this.forwarded.push(data.signal!.id);
    return super.publish(topic, event, options);
  }
}

/** A pubsub recording the last owner that acquired each lease; broker-like when it reaches other processes. */
class LeaseOwnerRecordingPubSub extends EventEmitterPubSub {
  readonly owners = new Map<string, string>();

  constructor(private readonly acrossProcesses: boolean) {
    super();
  }

  override get deliversAcrossProcesses(): boolean {
    return this.acrossProcesses;
  }
  override get redeliversUnacked(): boolean {
    return this.acrossProcesses;
  }

  override async acquireLease(key: string, owner: string, ttlMs: number) {
    const answer = await super.acquireLease(key, owner, ttlMs);
    if (answer.acquired) this.owners.set(key, owner);
    return answer;
  }

  override async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    const answer = await super.transferLease(key, fromOwner, toOwner, ttlMs);
    if (answer) this.owners.set(key, toOwner);
    return answer;
  }

  /** The key and last owner of a thread's lease. */
  threadLeaseOf(threadId: string): [string, string] {
    const entry = [...this.owners].find(([key]) => key.includes(threadId) && !key.includes('thread-claim'));
    if (!entry) throw new Error(`no lease of ${threadId} was taken`);
    return entry;
  }
}

/** A broker-like pubsub whose first release of a thread's lease waits for the test, as a slow lease provider's does. */
class HeldReleasePubSub extends BrokerLikePubSub {
  /** The thread whose lease release is held. */
  holdReleaseOf?: string;
  readonly releaseReached = gate();
  readonly releaseHeld = gate();
  #held = false;

  override async releaseLease(key: string, owner: string): Promise<void> {
    if (!this.#held && this.holdReleaseOf && key.includes(this.holdReleaseOf)) {
      this.#held = true;
      this.releaseReached.release();
      await this.releaseHeld.promise;
    }
    return super.releaseLease(key, owner);
  }
}

/** A pubsub whose first transfer of a thread's lease waits for the test, as a slow lease provider's does. */
class HeldTransferPubSub extends EventEmitterPubSub {
  /** The thread whose lease transfer is held. */
  holdTransferOf?: string;
  readonly transferReached = gate();
  readonly transferHeld = gate();

  override async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    if (this.holdTransferOf && key.includes(this.holdTransferOf)) {
      this.holdTransferOf = undefined;
      this.transferReached.release();
      await this.transferHeld.promise;
    }
    return super.transferLease(key, fromOwner, toOwner, ttlMs);
  }
}

/** Waits until the run a wake started has ended. */
async function wakeEnded(accepted: { action: string; output?: { getFullOutput: () => Promise<unknown> } }) {
  expect(accepted.action).toBe('wake');
  await accepted.output!.getFullOutput();
}

/** Stops the thread's run with `clearPendingSignals`, here or as a request from another process reaching this one. */
async function stopClearing(
  agent: ReturnType<typeof setup>['agent'],
  scope: { resourceId: string; threadId: string },
  runId: string,
  path: 'stopped here' | 'stopped by a request from another process',
) {
  if (path === 'stopped here') {
    agent.abortThreadStream({ ...scope, clearPendingSignals: true });
    return;
  }
  await agent.getPubSub().publish(agentThreadStreamTopic(scope.resourceId, scope.threadId), {
    type: 'run-abort-requested',
    runId,
    data: { type: 'run-abort-requested', runId, clearPendingSignals: true },
  });
}

function textOf(prompt: unknown): string {
  return JSON.stringify(prompt);
}

/** How many times `text` occurs in a model prompt. */
function occurrences(prompt: unknown, text: string): number {
  return textOf(prompt).split(text).length - 1;
}

/** The signal chunks of a stream that carry `contents`. */
function signalChunksOf(chunks: Array<{ type: string }>, contents: string) {
  return chunks.filter(chunk => chunk.type.startsWith('data-') && JSON.stringify(chunk).includes(contents));
}

const BARRIER = 'BARRIER_QUEUED_AFTER_THE_RUN';

/** A total timeout no run reaches on its own: the test elapses it through {@link holdDeadline}. */
const HELD_DEADLINE_MS = 3_600_017;

/**
 * Holds the timer of a run's total timeout of {@link HELD_DEADLINE_MS}, the only timer with that delay, so the
 * deadline elapses exactly when the test says. Every other timer runs as usual.
 */
function holdDeadline() {
  const realSetTimeout = globalThis.setTimeout;
  let fire: (() => void) | undefined;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== HELD_DEADLINE_MS) return realSetTimeout(handler, ms, ...args);
    const timer = realSetTimeout(() => {}, ms);
    fire = () => {
      clearTimeout(timer);
      handler(...args);
    };
    return timer;
  }) as typeof setTimeout);
  return {
    elapse: () => {
      if (!fire) throw new Error('the run armed no total timeout');
      fire();
    },
  };
}

/**
 * An evented agent with memory whose first model call asks for a tool that
 * waits for the test; later calls answer with text. Every prompt is recorded.
 */
function setup({
  memoryStore = new ObservedMemory(),
  withMemory = true,
  park = false,
  hangingCall,
  thinkingCall,
  stopWhen,
  totalMs,
  inputProcessors,
  pubsub = new EventEmitterPubSub(),
  inheritMemory = false,
  createMemory = storage => new MockMemory({ storage }),
  storage = new InMemoryStore(),
}: {
  /** Storage another setup uses, as a second process of one deployment shares it. */
  storage?: InMemoryStore;
  memoryStore?: InMemoryMemory;
  /** Give the agent no memory at all. */
  withMemory?: boolean;
  /** The agent's memory over the test's storage. */
  createMemory?: (storage: InMemoryStore) => MastraMemory;
  /** The model call after the tool asks for a tool that needs approval, so the run parks there. */
  park?: boolean;
  /** This model call streams nothing and ends only when its request is aborted. */
  hangingCall?: number;
  /** This model call streams reasoning, then answers once `thinkingHeld` is released, unless it was aborted. */
  thinkingCall?: number;
  stopWhen?: () => boolean;
  /** The run's total deadline. */
  totalMs?: number;
  inputProcessors?: Processor[];
  pubsub?: EventEmitterPubSub;
  /**
   * The agent has no memory of its own, and each run's request context hands it the memory, as a supervisor that
   * delegates to it does.
   */
  inheritMemory?: boolean;
} = {}) {
  const prompts: unknown[] = [];
  /** The thread's active run when each prompt reached the model, by prompt index. */
  const promptRunIds: Array<string | undefined> = [];
  const promptWaiters: Array<{ count: number; reached: () => void }> = [];
  const promptsReached = (count: number) =>
    new Promise<void>(resolve => {
      if (prompts.length >= count) resolve();
      else promptWaiters.push({ count, reached: resolve });
    });
  const toolGate = gate();
  const toolReached = gate();
  const barrierReached = gate();
  const thinking = gate();
  const thinkingHeld = gate();
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt, abortSignal }) => {
      prompts.push(prompt);
      promptRunIds.push(agent.getActiveThreadRunId(scope));
      const call = prompts.length;
      for (const waiter of promptWaiters) if (waiter.count <= call) waiter.reached();
      if (textOf(prompt).includes(BARRIER)) barrierReached.release();
      if (call === hangingCall) {
        return {
          warnings: [],
          stream: new ReadableStream<LanguageModelV2StreamPart>({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason), { once: true });
            },
          }),
        };
      }
      if (call === thinkingCall) {
        return {
          warnings: [],
          stream: new ReadableStream<LanguageModelV2StreamPart>({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'reasoning-start', id: 'thinking' });
              controller.enqueue({ type: 'reasoning-delta', id: 'thinking', delta: 'thinking' });
              abortSignal?.addEventListener('abort', () => controller.error(abortSignal.reason), { once: true });
              thinking.release();
              void thinkingHeld.promise.then(() => {
                if (abortSignal?.aborted) return;
                controller.enqueue({ type: 'reasoning-end', id: 'thinking' });
                controller.enqueue({ type: 'text-start', id: `text-${call}` });
                controller.enqueue({ type: 'text-delta', id: `text-${call}`, delta: `answer ${call}` });
                controller.enqueue({ type: 'text-end', id: `text-${call}` });
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              });
            },
          }),
        };
      }
      const toolName = call === 1 ? 'wait' : call === 2 && park ? 'confirm' : undefined;
      return {
        warnings: [],
        stream: convertArrayToReadableStream(
          toolName
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'tool-call', toolCallId: `call-${toolName}`, toolName, input: '{}' },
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
  const confirm = createTool({
    id: 'confirm',
    description: 'Needs the user to approve it',
    inputSchema: z.object({}),
    requireApproval: true,
    execute: async () => 'confirmed',
  });
  storage.stores.memory = memoryStore;
  const memory = createMemory(storage);
  const agent = createEventedAgent({
    agent: new Agent({
      id: 'stored-signals',
      name: 'stored-signals',
      instructions: 'Test',
      model,
      ...(withMemory && !inheritMemory ? { memory } : {}),
      tools: { wait, confirm },
      ...(inputProcessors ? { inputProcessors } : {}),
    }),
    pubsub,
  });
  const mastra = new Mastra({ agents: { owner: agent }, storage, pubsub, logger: false });
  const scope = { resourceId: `resource-${crypto.randomUUID()}`, threadId: `thread-${crypto.randomUUID()}` };
  /** Starts the run, without waiting for anything. */
  const begin = async (memoryOptions: { readOnly?: boolean } = {}) => {
    const requestContext = inheritMemory ? new RequestContext() : undefined;
    requestContext?.setRaw(MASTRA_INHERITED_MEMORY_KEY, { agentId: 'stored-signals', memory });
    const stream = await agent.stream('Start', {
      ...(requestContext ? { requestContext } : {}),
      memory: {
        thread: scope.threadId,
        resource: scope.resourceId,
        ...(memoryOptions.readOnly ? { options: { readOnly: true } } : {}),
      },
      maxSteps: 4,
      ...(stopWhen ? { stopWhen } : {}),
      ...(totalMs ? { modelSettings: { timeout: { totalMs } } } : {}),
    });
    const chunks: Array<{ type: string; payload?: any; data?: any }> = [];
    // Rejects when the run reports an error, so a test that expects none sees it.
    const done = (async () => {
      for await (const chunk of stream.fullStream) chunks.push(chunk as (typeof chunks)[number]);
      const error = chunks.find(chunk => chunk.type === 'error');
      if (error) throw error.payload?.error ?? new Error('the run reported an error');
    })();
    return { stream, done, chunks };
  };
  /** Starts the run and waits until its tool holds it. */
  const start = async (memoryOptions: { readOnly?: boolean } = {}) => {
    const started = await begin(memoryOptions);
    await toolReached.promise;
    return started;
  };
  /**
   * Queues a message behind the run and waits for its model call. Queued
   * messages start after every follow-up turn the run left, so once this
   * returns no follow-up turn of the run is still to come.
   */
  const afterFollowUps = async () => {
    const barrier = agent.queueMessage(BARRIER, scope);
    await barrier.accepted;
    return barrierReached.promise;
  };
  /** The thread's saved messages, as memory reads them. */
  const savedMessages = async () =>
    (await memoryStore.listMessages({ threadId: scope.threadId, perPage: false })).messages;
  return {
    agent,
    mastra,
    storage,
    memoryStore,
    scope,
    prompts,
    promptRunIds,
    promptsReached,
    toolGate,
    toolReached,
    thinking,
    thinkingHeld,
    begin,
    start,
    afterFollowUps,
    savedMessages,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('signals of a running evented agent kept in memory storage', () => {
  it('delivers two sends made back to back to the next model call in send order', async () => {
    const memoryStore = new ObservedMemory();
    // The first insert is slow; the second send must still reach the store after it.
    const firstInsert = gate();
    let held = false;
    memoryStore.beforeEnqueue = async () => {
      if (held) return;
      held = true;
      await firstInsert.promise;
    };
    const { agent, scope, prompts, toolGate, start } = setup({ memoryStore });
    const { stream, done, chunks } = await start();
    const first = agent.sendSignal({ type: 'user', contents: 'FIRST_SEND' }, scope);
    const second = agent.sendSignal({ type: 'user', contents: 'SECOND_SEND' }, scope);
    firstInsert.release();
    await expect(first.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    await expect(second.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([
      { op: 'enqueue', id: first.signal.id, toRunId: stream.runId },
      { op: 'enqueue', id: second.signal.id, toRunId: stream.runId },
    ]);
    toolGate.release();
    await done;

    const afterTool = textOf(prompts[1]);
    expect(occurrences(prompts[1], 'FIRST_SEND')).toBe(1);
    expect(occurrences(prompts[1], 'SECOND_SEND')).toBe(1);
    expect(afterTool.indexOf('SECOND_SEND')).toBeGreaterThan(afterTool.indexOf('FIRST_SEND'));
    expect(prompts).toHaveLength(2);
    // Each drain after the one that took them skips them, so the stream shows each signal once.
    expect(signalChunksOf(chunks, 'FIRST_SEND')).toHaveLength(1);
    expect(signalChunksOf(chunks, 'SECOND_SEND')).toHaveLength(1);
  });

  it('does not report a failed insert as delivered, and the next send on the thread still arrives', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup();
    const { done } = await start();
    (memoryStore as ObservedMemory).failNextEnqueue = true;
    const failed = agent.sendSignal({ type: 'user', contents: 'LOST_SEND' }, scope);
    await expect(failed.accepted).rejects.toThrow('memory storage unavailable');
    const next = agent.sendSignal({ type: 'user', contents: 'LATER_SEND' }, scope);
    await expect(next.accepted).resolves.toMatchObject({ action: 'deliver' });
    toolGate.release();
    await done;

    expect(occurrences(prompts[1], 'LATER_SEND')).toBe(1);
    expect(prompts.map(textOf).some(prompt => prompt.includes('LOST_SEND'))).toBe(false);
  });

  it('rejects a send to a run whose thread is gone from its memory storage, naming the thread', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup();
    const { done } = await start();
    await memoryStore.deleteThread({ threadId: scope.threadId });
    const sent = agent.sendSignal({ type: 'user', contents: 'NO_THREAD_SEND' }, scope);
    await expect(sent.accepted).rejects.toThrow(`Thread ${scope.threadId} of resource ${scope.resourceId}`);
    toolGate.release();
    await done.catch(() => {});

    expect(prompts.map(textOf).some(prompt => prompt.includes('NO_THREAD_SEND'))).toBe(false);
  });

  it('shows a subscriber that joins while a signal waits the pending message once, and a later one not', async () => {
    type ThreadChunk = { type: string; runId?: string };
    /** Reads a thread subscription until `last` matches a chunk, which ends the read. */
    const readUntil = async (stream: AsyncIterable<unknown>, last: (chunk: ThreadChunk) => boolean) => {
      const chunks: ThreadChunk[] = [];
      for await (const chunk of stream as AsyncIterable<ThreadChunk>) {
        chunks.push(chunk);
        if (last(chunk)) break;
      }
      return chunks;
    };
    const pendingChunksOf = (chunks: ThreadChunk[], contents: string) =>
      chunks.filter(chunk => chunk.type === 'data-user-message-pending' && JSON.stringify(chunk).includes(contents));
    const { agent, memoryStore, scope, toolGate, start } = setup();
    const { stream, done } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'WAITING_FOR_THE_RUN' }, scope);
    await sent.accepted;
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([
      expect.objectContaining({ id: sent.signal.id }),
    ]);

    // Joins after the send, so only the thread's pending input tells it about the signal.
    const joined = await agent.subscribeToThread(scope);
    const joinedRead = readUntil(joined.stream, chunk => chunk.type === 'finish' && chunk.runId === stream.runId);
    toolGate.release();
    await done;
    const joinedChunks = await joinedRead;
    joined.unsubscribe();
    expect(pendingChunksOf(joinedChunks, 'WAITING_FOR_THE_RUN')).toHaveLength(1);

    // The run took it; a subscriber joining now reads it from history, not as pending input.
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    const later = await agent.subscribeToThread(scope);
    const wake = agent.sendSignal({ type: 'user', contents: 'WAKES_THE_THREAD_AGAIN' }, scope);
    const woken = await wake.accepted;
    expect(woken.action).toBe('wake');
    const laterChunks = await readUntil(later.stream, chunk => chunk.type === 'finish' && chunk.runId === woken.runId);
    later.unsubscribe();
    expect(pendingChunksOf(laterChunks, 'WAITING_FOR_THE_RUN')).toEqual([]);
  });

  it('cancels a signal no drain took yet, resolves with its id, and never delivers it', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start, savedMessages } = setup();
    const { done } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'CANCELLED_SEND' }, scope);
    await sent.accepted;
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([
      expect.objectContaining({ id: sent.signal.id }),
    ]);
    await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [sent.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [sent.signal.id],
    });
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    toolGate.release();
    await done;

    expect(prompts.map(textOf).some(prompt => prompt.includes('CANCELLED_SEND'))).toBe(false);
    expect(prompts).toHaveLength(2);
    expect((await savedMessages()).some(message => message.id === sent.signal.id)).toBe(false);
  });

  it('stores and delivers a signal sent again after it was cancelled', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup();
    const { done } = await start();
    const signal = createSignal({ type: 'user', contents: 'CANCELLED_THEN_RESENT' });
    await agent.sendSignal(signal, scope).accepted;
    await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [signal.id] })).resolves.toEqual({
      cancelledSignalIds: [signal.id],
    });

    await agent.sendSignal(signal, scope).accepted;
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toHaveLength(1);
    toolGate.release();
    await done;

    expect(prompts.map(textOf).some(prompt => prompt.includes('CANCELLED_THEN_RESENT'))).toBe(true);
  });

  it('keeps a signal sent right after a stop that clears the thread, and delivers it', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start, afterFollowUps } = setup();
    const { done } = await start();
    const cleared = agent.sendSignal({ type: 'user', contents: 'CLEARED_BY_THE_STOP' }, scope);
    await cleared.accepted;
    agent.abortThreadStream({ ...scope, clearPendingSignals: true });
    const later = agent.sendSignal({ type: 'user', contents: 'SENT_AFTER_THE_STOP' }, scope);
    await expect(later.accepted).resolves.toMatchObject({ action: 'deliver' });
    toolGate.release();
    await done.catch(() => {});
    await afterFollowUps();

    expect(prompts.map(textOf).some(prompt => prompt.includes('CLEARED_BY_THE_STOP'))).toBe(false);
    // The stopped run took nothing more; the thread's next run takes it with its first request.
    const delivered = prompts.filter(prompt => textOf(prompt).includes('SENT_AFTER_THE_STOP'));
    expect(delivered.length).toBeGreaterThan(0);
    expect(occurrences(delivered[0], 'SENT_AFTER_THE_STOP')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it.each(['stopped here', 'stopped by a request from another process'] as const)(
    'keeps a signal stored for the run that took the thread when the clear of a stop reaches the store after it (%s)',
    async path => {
      const memoryStore = new ObservedMemory();
      const { agent, scope, prompts, toolGate, start, afterFollowUps } = setup({ memoryStore });
      const { stream, done } = await start();
      // The stop checked that the run holds the thread. Before its clear reads the thread's pending rows, a run of
      // another process takes the thread and a sender there stores a signal for it.
      const successorRunId = `successor-run-${crypto.randomUUID()}`;
      const forSuccessor = createSignal({ type: 'user', contents: 'SENT_TO_THE_SUCCESSOR' });
      const successorStored = gate();
      memoryStore.beforeListPending = async () => {
        memoryStore.beforeListPending = undefined;
        await memoryStore.setSignalRun({ threadId: scope.threadId, runId: successorRunId });
        await expect(
          memoryStore.enqueuePendingSignal({ message: forSuccessor.toDBMessage(scope), toRunId: successorRunId }),
        ).resolves.toBe('accepted');
        successorStored.release();
      };
      await stopClearing(agent, scope, stream.runId, path);
      await successorStored.promise;
      // Queued behind the clear's write for the thread, so it answers once the clear is done.
      await agent.cancelQueuedMessages({ ...scope, signalIds: [`unknown-${crypto.randomUUID()}`] });
      toolGate.release();
      await done.catch(() => {});
      await afterFollowUps();

      const delivered = prompts.reduce<number>(
        (count, prompt) => count + occurrences(prompt, 'SENT_TO_THE_SUCCESSOR'),
        0,
      );
      const pending = (await memoryStore.listPendingSignals({ threadId: scope.threadId })).filter(
        row => row.id === forSuccessor.id,
      ).length;
      // Still pending for the successor, or delivered once by the run that took the thread here afterwards.
      expect(delivered + pending).toBe(1);
    },
  );

  it('clears the signals left for a run stopped by a request from another process', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, start, afterFollowUps } = setup({ memoryStore });
    const { stream, done } = await start();
    const cleared = agent.sendSignal({ type: 'user', contents: 'CLEARED_BY_THE_REMOTE_STOP' }, scope);
    await expect(cleared.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    const clearing = gate();
    memoryStore.beforeListPending = async () => {
      memoryStore.beforeListPending = undefined;
      clearing.release();
    };
    await stopClearing(agent, scope, stream.runId, 'stopped by a request from another process');
    await clearing.promise;
    // Queued behind the clear's write for the thread, so it reads what the clear left.
    await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [cleared.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [],
    });
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    toolGate.release();
    await done.catch(() => {});
    await afterFollowUps();

    expect(prompts.some(prompt => textOf(prompt).includes('CLEARED_BY_THE_REMOTE_STOP'))).toBe(false);
  });

  it('cancels nothing once a run claimed the signal, which reaches its transcript', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup();
    const { stream, done } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'TAKEN_SEND' }, scope);
    await sent.accepted;
    // The run's next claim takes the row, as the drain after the tool does.
    await memoryStore.claimPendingSignals({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [sent.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [],
    });
    toolGate.release();
    await done;

    expect(occurrences(prompts[1], 'TAKEN_SEND')).toBe(1);
  });

  it('makes a send that finds the run closed the next turn in the process holding the run', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start, afterFollowUps } = setup();
    const { stream, done } = await start();
    // The executing process closed the run before this send was stored, as finalize does before FINISH.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const sent = agent.sendSignal({ type: 'user', contents: 'AFTER_CLOSE_SEND' }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    const followUpsDone = afterFollowUps();
    toolGate.release();
    await done;
    await followUpsDone;

    expect(textOf(prompts[1])).not.toContain('AFTER_CLOSE_SEND');
    const followUps = prompts.slice(2).filter(prompt => !textOf(prompt).includes(BARRIER));
    expect(followUps).toHaveLength(1);
    expect(occurrences(followUps[0], 'AFTER_CLOSE_SEND')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('stores a forwarded signal for the next turn on redelivery when its first store for the thread failed', async () => {
    const memoryStore = new ObservedMemory();
    const pubsub = new UnackedReportingPubSub();
    const { scope, prompts, toolGate, start, afterFollowUps } = setup({ memoryStore, pubsub });
    const { stream, done } = await start();
    // The executing process closed the run before the forwarded signal was stored, as finalize does before FINISH.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const signal = createSignal({ type: 'user', contents: 'FORWARDED_AFTER_CLOSE' });
    // The first insert for the thread, the one after the run answered closed, fails.
    memoryStore.beforeEnqueue = async (message, toRunId) => {
      if (message.id !== signal.id || toRunId) return;
      memoryStore.beforeEnqueue = undefined;
      throw new Error('memory storage unavailable');
    };
    // A replica that does not hold the run forwards the signal without storing it. The broker delivers the event
    // again once its first delivery failed.
    const event = {
      type: 'signal-enqueued',
      runId: stream.runId,
      data: {
        type: 'signal-enqueued',
        runId: stream.runId,
        signal: JSON.parse(JSON.stringify(signal)),
        sourceId: 'another-replica',
      },
    };
    const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
    const unacked = gate();
    pubsub.onUnacked = failed => {
      if (failed.data?.signal?.id === signal.id) unacked.release();
    };
    const ackedForSignal = () => pubsub.acked.filter(acked => acked.data?.signal?.id === signal.id);
    await pubsub.publish(topic, event);
    await unacked.promise;
    // A broker delivers again only a delivery that was not acknowledged.
    expect(ackedForSignal()).toEqual([]);
    await pubsub.publish(topic, event);
    const followUpsDone = afterFollowUps();
    toolGate.release();
    await done;
    await followUpsDone;

    expect(textOf(prompts[1])).not.toContain('FORWARDED_AFTER_CLOSE');
    const followUps = prompts.slice(2).filter(prompt => !textOf(prompt).includes(BARRIER));
    expect(followUps).toHaveLength(1);
    expect(occurrences(followUps[0], 'FORWARDED_AFTER_CLOSE')).toBe(1);
    expect(ackedForSignal()).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  // The run closed before the forwarded insert, which then keeps the signal as a pending row for the thread's next
  // turn. A cancel handled while that insert waited must still find the row.
  it.each([
    ['a marked forward', true],
    ['an unmarked forward', false],
  ] as const)('leaves nothing of %s cancelled while its insert for a run that closed waited', async (_case, queued) => {
    const memoryStore = new ObservedMemory();
    const pubsub = new UnackedReportingPubSub();
    const { scope, prompts, toolGate, start, afterFollowUps } = setup({ memoryStore, pubsub });
    const { stream, done } = await start();
    // The executing process closed the run before the forwarded signal was stored, as finalize does before FINISH.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const signal = createSignal({ type: 'user', contents: 'CANCELLED_WHILE_STORED' });
    const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
    const presented: string[] = [];
    await pubsub.subscribe(topic, event => {
      const data = event.data as { type?: string; chunk?: { type: string; data?: { id?: string } } };
      if (data?.type === 'user-message-presentation' && data.chunk?.data?.id === signal.id) {
        presented.push(data.chunk.type);
      }
    });
    // A delivery is acknowledged once the process holding the run handled it.
    const cancelHandled = gate();
    const forwardHandled = gate();
    pubsub.onAcked = event => {
      const data = event.data as { type?: string; signalIds?: string[]; signal?: { id: string } };
      if (data?.type === 'signals-cancelled' && data.signalIds?.includes(signal.id)) cancelHandled.release();
      if (data?.type === 'signal-enqueued' && data.signal?.id === signal.id) forwardHandled.release();
    };
    // The cancel arrives while the insert for the run is on its way to the store.
    memoryStore.beforeEnqueue = async (message, toRunId) => {
      if (message.id !== signal.id || toRunId !== stream.runId) return;
      await pubsub.publish(topic, {
        type: 'signals-cancelled',
        data: { type: 'signals-cancelled', signalIds: [signal.id] },
      });
      await cancelHandled.promise;
    };

    await pubsub.publish(topic, {
      type: 'signal-enqueued',
      runId: stream.runId,
      data: {
        type: 'signal-enqueued',
        runId: stream.runId,
        signal: JSON.parse(JSON.stringify(signal)),
        sourceId: 'another-replica',
        ...(queued ? { queued } : {}),
      },
    });
    await forwardHandled.promise;
    const followUpsDone = afterFollowUps();
    toolGate.release();
    await done;
    await followUpsDone;

    expect(prompts.filter(prompt => textOf(prompt).includes('CANCELLED_WHILE_STORED'))).toEqual([]);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    expect(presented).toEqual(['data-user-message-cancelled']);
    // The delete comes after both inserts.
    expect(
      memoryStore.calls.filter(
        call =>
          (call.op === 'enqueue' && call.id === signal.id) || (call.op === 'cancel' && call.ids.includes(signal.id)),
      ),
    ).toEqual([
      { op: 'enqueue', id: signal.id, toRunId: stream.runId },
      { op: 'enqueue', id: signal.id },
      { op: 'cancel', ids: [signal.id] },
    ]);
  });

  it("leaves the signals the run left pending when a run of another process took the thread, for the thread's next run", async () => {
    const memoryStore = new ObservedMemory();
    const pubsub = new LeaseTakenElsewherePubSub();
    const { agent, scope, prompts, toolGate, start, begin, savedMessages } = setup({ memoryStore, pubsub });
    const { stream, done } = await start();
    // The executing process closed the run before these sends were stored, so they are left for the thread's next run.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const first = agent.sendSignal({ type: 'user', contents: 'FIRST_LEFT_BY_THE_RUN' }, scope);
    await expect(first.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    const second = agent.sendSignal({ type: 'user', contents: 'SECOND_LEFT_BY_THE_RUN' }, scope);
    await expect(second.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    // The run's end-of-run check finds the thread taken by a run whose memory storage this process can't resolve.
    pubsub.takeLeaseOf = scope.threadId;
    toolGate.release();
    await done;
    await pubsub.lostLeaseAnswered.promise;

    expect(await pubsub.getLeaseOwner(pubsub.takenKey!)).toBe(pubsub.remoteRunId);
    expect(prompts).toHaveLength(2);

    // The run of the other process ended without reading this store; the thread's next run here claims both.
    await pubsub.releaseLease(pubsub.takenKey!, pubsub.remoteRunId);
    const next = await begin();
    await next.done;
    const saved = await savedMessages();
    // The check that lost the thread neither reported its follow-up as failed nor touched the rows.
    expect(pubsub.failedRunIds).toEqual([]);
    expect(pubsub.forwarded).toEqual([]);
    expect(memoryStore.calls.filter(call => call.op === 'cancel')).toEqual([]);
    // Each send was refused for the closed run, then inserted once for the thread's next run.
    expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([
      { op: 'enqueue', id: first.signal.id, toRunId: stream.runId },
      { op: 'enqueue', id: first.signal.id },
      { op: 'enqueue', id: second.signal.id, toRunId: stream.runId },
      { op: 'enqueue', id: second.signal.id },
    ]);
    expect(prompts).toHaveLength(3);
    for (const [signal, contents] of [
      [first.signal, 'FIRST_LEFT_BY_THE_RUN'],
      [second.signal, 'SECOND_LEFT_BY_THE_RUN'],
    ] as const) {
      expect(occurrences(prompts[2], contents)).toBe(1);
      expect(saved.filter(message => message.id === signal.id)).toHaveLength(1);
    }
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it.each(['by id', 'by a stop that clears the thread'] as const)(
    "cancels a signal the run left while the thread's next turn waits for its lease, and that turn never sees it (%s)",
    async path => {
      const memoryStore = new ObservedMemory();
      const pubsub = new HeldTransferPubSub();
      const { agent, scope, prompts, toolGate, start, afterFollowUps } = setup({ memoryStore, pubsub });
      const { stream, done } = await start();
      // The executing process closed the run before these sends were stored, so they are left for the thread's next
      // turn: the first is its input, the second waits for its first model request.
      await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
      const input = agent.sendSignal({ type: 'user', contents: 'INPUT_OF_THE_NEXT_TURN' }, scope);
      await expect(input.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
      const cancelled = agent.sendSignal({ type: 'user', contents: 'CANCELLED_WHILE_THE_TURN_WAITS' }, scope);
      await expect(cancelled.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
      // The run's end-of-run check chose the next turn's input and waits for the thread's lease.
      pubsub.holdTransferOf = scope.threadId;
      toolGate.release();
      await done;
      await pubsub.transferReached.promise;

      if (path === 'by id') {
        await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [cancelled.signal.id] })).resolves.toEqual({
          cancelledSignalIds: [cancelled.signal.id],
        });
        expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([
          expect.objectContaining({ id: input.signal.id }),
        ]);
      } else {
        agent.abortThreadStream({ ...scope, clearPendingSignals: true });
        // Queued behind the clear's write for the thread, so it reads what the clear left.
        await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [cancelled.signal.id] })).resolves.toEqual({
          cancelledSignalIds: [],
        });
        expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
      }
      pubsub.transferHeld.release();
      await afterFollowUps();

      const turns = prompts.slice(2).filter(prompt => !textOf(prompt).includes(BARRIER));
      expect(turns.map(prompt => occurrences(prompt, 'INPUT_OF_THE_NEXT_TURN'))).toEqual(path === 'by id' ? [1] : []);
      expect(prompts.some(prompt => textOf(prompt).includes('CANCELLED_WHILE_THE_TURN_WAITS'))).toBe(false);
      expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    },
  );

  it("clears the thread's signals on a stop while the next turn waits for its lease and the ended run is still the signal run", async () => {
    const memoryStore = new ObservedMemory();
    const pubsub = new HeldTransferPubSub();
    const { agent, scope, prompts, toolGate, start, afterFollowUps } = setup({ memoryStore, pubsub });
    const { stream, done } = await start();
    // The executing process closed the run before these sends were stored, so they are left for the thread's next
    // turn: the first is its input, the second waits for its first model request.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const input = agent.sendSignal({ type: 'user', contents: 'INPUT_OF_THE_NEXT_TURN' }, scope);
    await expect(input.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    const other = agent.sendSignal({ type: 'user', contents: 'OTHER_LEFT_BY_THE_RUN' }, scope);
    await expect(other.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    // The run's end-of-run check chose the next turn's input and waits for the thread's lease.
    pubsub.holdTransferOf = scope.threadId;
    toolGate.release();
    await done;
    await pubsub.transferReached.promise;
    // As a close of the run that never reached the store leaves it, the ended run is still the thread's signal run.
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });

    agent.abortThreadStream({ ...scope, clearPendingSignals: true });
    // Queued behind the clear's write for the thread, so it reads what the clear left.
    await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [other.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [],
    });
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    pubsub.transferHeld.release();
    await afterFollowUps();

    expect(prompts.some(prompt => textOf(prompt).includes('INPUT_OF_THE_NEXT_TURN'))).toBe(false);
    expect(prompts.some(prompt => textOf(prompt).includes('OTHER_LEFT_BY_THE_RUN'))).toBe(false);
  });

  it("reports a forwarded signal it stored for a run to that run's pending-signal listeners once", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, start } = setup({ memoryStore });
    const { stream, done } = await start();
    const notified: Array<{ id: string }> = [];
    const unsubscribe = agentThreadStreamRuntime.subscribePendingSignals(
      stream.runId,
      signals => notified.push(...signals),
      agent.getPubSub(),
    );
    const signal = createSignal({ type: 'user', contents: 'FORWARDED_TO_THE_RUN' });
    const stored = gate();
    memoryStore.afterEnqueue = async message => {
      if (message.id === signal.id) stored.release();
    };
    // A replica that does not hold the run forwards the signal without storing it, and this process stores it.
    await agent.getPubSub().publish(agentThreadStreamTopic(scope.resourceId, scope.threadId), {
      type: 'signal-enqueued',
      runId: stream.runId,
      data: {
        type: 'signal-enqueued',
        runId: stream.runId,
        signal: JSON.parse(JSON.stringify(signal)),
        sourceId: 'another-replica',
      },
    });
    await stored.promise;
    toolGate.release();
    await done;
    unsubscribe();

    expect(notified.map(({ id }) => id)).toEqual([signal.id]);
    expect(occurrences(prompts[1], 'FORWARDED_TO_THE_RUN')).toBe(1);
  });

  it.each(['sent in this process', 'forwarded by another process'] as const)(
    "does not report a signal stored for a run to the thread's next run when its insert answered after that run started (%s)",
    async path => {
      const memoryStore = new ObservedMemory();
      const { agent, scope, prompts, toolGate, start } = setup({ memoryStore });
      const { stream, done } = await start();
      // The insert for the first run commits, and its answer reaches the sender only after the next run started.
      const committed = gate();
      const answer = gate();
      memoryStore.afterEnqueue = async () => {
        memoryStore.afterEnqueue = undefined;
        committed.release();
        await answer.promise;
      };
      const signal = createSignal({ type: 'user', contents: 'SENT_TO_THE_FIRST_RUN' });
      let accepted: Promise<unknown> | undefined;
      if (path === 'sent in this process') {
        accepted = agent.sendSignal(signal, scope).accepted;
      } else {
        // A replica that does not hold the run forwards the signal without storing it, and this process stores it.
        await agent.getPubSub().publish(agentThreadStreamTopic(scope.resourceId, scope.threadId), {
          type: 'signal-enqueued',
          runId: stream.runId,
          data: {
            type: 'signal-enqueued',
            runId: stream.runId,
            signal: JSON.parse(JSON.stringify(signal)),
            sourceId: 'another-replica',
          },
        });
      }
      await committed.promise;
      toolGate.release();
      await done;
      expect(occurrences(prompts[1], 'SENT_TO_THE_FIRST_RUN')).toBe(1);

      const nextRunId = `next-run-${crypto.randomUUID()}`;
      const preparing = gate();
      memoryStore.beforeSetSignalRun = async () => {
        memoryStore.beforeSetSignalRun = undefined;
        preparing.release();
      };
      const next = agent.stream('Second', {
        runId: nextRunId,
        memory: { thread: scope.threadId, resource: scope.resourceId },
        maxSteps: 4,
      });
      await preparing.promise;
      const notified: unknown[] = [];
      const unsubscribe = agentThreadStreamRuntime.subscribePendingSignals(
        nextRunId,
        signals => notified.push(...signals),
        agent.getPubSub(),
      );
      answer.release();
      if (accepted) await expect(accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
      for await (const _chunk of (await next).fullStream);
      unsubscribe();

      expect(notified).toEqual([]);
    },
  );

  it('starts the next turn for a send that lands as the run ends, before the run gave its lease back', async () => {
    // Shared by every process, as a store behind a pubsub that reaches other processes is.
    const memoryStore = new SharedObservedMemory();
    // The send's insert waits until the run ended and its own end-of-run check read the store.
    const firstInsert = gate();
    let held = false;
    memoryStore.beforeEnqueue = async () => {
      if (held) return;
      held = true;
      await firstInsert.promise;
    };
    const pubsub = new HeldReleasePubSub();
    const { agent, scope, prompts, promptsReached, toolGate, start, afterFollowUps } = setup({ memoryStore, pubsub });
    pubsub.holdReleaseOf = scope.threadId;
    const { stream, done } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'LANDS_AS_THE_RUN_ENDS' }, scope);
    toolGate.release();
    await done;
    // The ended run's release of the thread lease has not landed.
    await pubsub.releaseReached.promise;
    firstInsert.release();
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    await promptsReached(3);
    pubsub.releaseHeld.release();
    await afterFollowUps();

    expect(occurrences(prompts[1], 'LANDS_AS_THE_RUN_ENDS')).toBe(0);
    expect(occurrences(prompts[2], 'LANDS_AS_THE_RUN_ENDS')).toBe(1);
    expect(prompts.slice(2).filter(prompt => !textOf(prompt).includes(BARRIER))).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('delivers to the first model request a signal sent while stream() has reserved the thread', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, begin } = setup({ memoryStore });
    // Preparation names the run on the thread right before the workflow starts; until then the run is only
    // reserved here.
    const reserved = gate();
    const named = gate();
    memoryStore.beforeSetSignalRun = async () => {
      memoryStore.beforeSetSignalRun = undefined;
      reserved.release();
      await named.promise;
    };
    const starting = begin();
    await reserved.promise;
    // Answered at once, as for a run that keeps its signals in memory; the signal waits in this process.
    const first = agent.sendSignal({ type: 'user', contents: 'FIRST_WHILE_RESERVED' }, scope);
    const second = agent.sendSignal({ type: 'user', contents: 'SECOND_WHILE_RESERVED' }, scope);
    await expect(first.accepted).resolves.toMatchObject({ action: 'deliver' });
    await expect(second.accepted).resolves.toMatchObject({ action: 'deliver' });
    expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([]);
    named.release();
    const { stream, done, chunks } = await starting;
    toolGate.release();
    await done;

    // Moved into the store for the run before its first model request, in send order.
    expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([
      { op: 'enqueue', id: first.signal.id, toRunId: stream.runId },
      { op: 'enqueue', id: second.signal.id, toRunId: stream.runId },
    ]);
    const firstRequest = textOf(prompts[0]);
    expect(occurrences(prompts[0], 'FIRST_WHILE_RESERVED')).toBe(1);
    expect(occurrences(prompts[0], 'SECOND_WHILE_RESERVED')).toBe(1);
    expect(firstRequest.indexOf('SECOND_WHILE_RESERVED')).toBeGreaterThan(firstRequest.indexOf('FIRST_WHILE_RESERVED'));
    expect(prompts.slice(1).some(prompt => occurrences(prompt, 'FIRST_WHILE_RESERVED') > 1)).toBe(false);
    expect(signalChunksOf(chunks, 'FIRST_WHILE_RESERVED')).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it("keeps a signal sent while stream() has reserved the thread when storing it fails, and the run's end starts a turn with it once", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, begin, afterFollowUps } = setup({ memoryStore });
    const reserved = gate();
    const named = gate();
    memoryStore.beforeSetSignalRun = async () => {
      memoryStore.beforeSetSignalRun = undefined;
      reserved.release();
      await named.promise;
    };
    const starting = begin();
    await reserved.promise;
    const sent = agent.sendSignal({ type: 'user', contents: 'STORE_FAILED_ONCE' }, scope);
    await expect(sent.accepted).resolves.toMatchObject({ action: 'deliver' });
    // The run's registration moves the signal into the store, and that insert fails.
    memoryStore.failNextEnqueue = true;
    named.release();
    const { done } = await starting;
    const followUpsDone = afterFollowUps();
    toolGate.release();
    await done;
    expect(prompts.slice(0, 2).some(prompt => textOf(prompt).includes('STORE_FAILED_ONCE'))).toBe(false);

    // With no other run started, the run's end stores the signal for the thread and starts its next turn.
    await followUpsDone;
    const delivered = prompts.slice(2).filter(prompt => !textOf(prompt).includes(BARRIER));
    expect(delivered).toHaveLength(1);
    expect(occurrences(delivered[0], 'STORE_FAILED_ONCE')).toBe(1);
    expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([{ op: 'enqueue', id: sent.signal.id }]);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it("starts the thread's next turn with a signal that joined a follow-up turn that failed to start", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, promptsReached, toolGate, start } = setup({ memoryStore });
    const { stream, done } = await start();
    // The run closed before this send was stored, so it becomes the thread's next turn.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const leftover = agent.sendSignal({ type: 'user', contents: 'LEFT_FOR_THE_NEXT_TURN' }, scope);
    await expect(leftover.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    // The follow-up turn's preparation waits for a signal to join it, then fails.
    const preparing = gate();
    const joined = gate();
    memoryStore.beforeSetSignalRun = async () => {
      memoryStore.beforeSetSignalRun = undefined;
      preparing.release();
      await joined.promise;
      throw new Error('memory storage unavailable');
    };
    toolGate.release();
    await done;
    await preparing.promise;
    const joiner = agent.sendSignal({ type: 'user', contents: 'JOINED_THE_FAILED_TURN' }, scope);
    await expect(joiner.accepted).resolves.toMatchObject({ action: 'deliver' });
    joined.release();
    await promptsReached(3);

    expect(prompts.slice(0, 2).some(prompt => textOf(prompt).includes('JOINED_THE_FAILED_TURN'))).toBe(false);
    expect(occurrences(prompts[2], 'LEFT_FOR_THE_NEXT_TURN')).toBe(1);
    expect(occurrences(prompts[2], 'JOINED_THE_FAILED_TURN')).toBe(1);
  });

  it('delivers to the first model request a signal that joined a wake before its run started', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate } = setup({ memoryStore });
    const wake = agent.sendSignal({ type: 'user', contents: 'WAKES_THE_THREAD' }, scope);
    const joined = agent.sendSignal({ type: 'user', contents: 'JOINS_THE_WAKE' }, scope);
    toolGate.release();
    const woken = await wake.accepted;
    expect(woken.action).toBe('wake');
    // Answered once its insert for the woken run committed.
    await expect(joined.accepted).resolves.toEqual({ action: 'deliver', runId: woken.runId });
    expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([
      { op: 'enqueue', id: joined.signal.id, toRunId: woken.runId },
    ]);
    await wakeEnded(woken);

    expect(occurrences(prompts[0], 'WAKES_THE_THREAD')).toBe(1);
    expect(occurrences(prompts[0], 'JOINS_THE_WAKE')).toBe(1);
    expect(textOf(prompts[0]).indexOf('JOINS_THE_WAKE')).toBeGreaterThan(
      textOf(prompts[0]).indexOf('WAKES_THE_THREAD'),
    );
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('answers both senders of a signal sent twice with one id while a wake starts, and delivers it once', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, savedMessages } = setup({ memoryStore });
    const id = `retried-${crypto.randomUUID()}`;
    const wake = agent.sendSignal({ type: 'user', contents: 'WAKES_THE_THREAD' }, scope);
    // A client retrying its send with the same id before the woken run started.
    const first = agent.sendSignal({ type: 'user', contents: 'SENT_TWICE', id }, scope);
    const retry = agent.sendSignal({ type: 'user', contents: 'SENT_TWICE', id }, scope);
    let firstAnswer: unknown;
    void first.accepted.then(answer => (firstAnswer = answer));
    toolGate.release();
    const woken = await wake.accepted;
    await expect(retry.accepted).resolves.toEqual({ action: 'deliver', runId: woken.runId });
    await wakeEnded(woken);

    // Settled long before the woken run ended, with the retry's answer.
    expect(firstAnswer).toEqual({ action: 'deliver', runId: woken.runId });
    expect(occurrences(prompts[0], 'SENT_TWICE')).toBe(1);
    expect((await savedMessages()).filter(message => message.id === id)).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('rejects a send that joined a wake when its insert for the woken run fails', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate } = setup({ memoryStore });
    memoryStore.failNextEnqueue = true;
    const wake = agent.sendSignal({ type: 'user', contents: 'WAKES_THE_THREAD' }, scope);
    const joined = agent.sendSignal({ type: 'user', contents: 'NEVER_STORED' }, scope);
    toolGate.release();
    const woken = await wake.accepted;
    await expect(joined.accepted).rejects.toThrow('memory storage unavailable');
    await wakeEnded(woken);

    expect(prompts.map(textOf).some(prompt => prompt.includes('NEVER_STORED'))).toBe(false);
  });

  it('cancels a send that joined a wake of an agent whose signals stay in memory', async () => {
    const { agent, scope, toolGate } = setup({ memoryStore: new NoPendingSignalsMemory() });
    const wake = agent.sendSignal({ type: 'user', contents: 'WAKES_THE_THREAD' }, scope);
    const joined = agent.sendSignal({ type: 'user', contents: 'CANCELLED_BEFORE_THE_RUN' }, scope);
    await expect(agent.cancelQueuedMessages({ ...scope, signalIds: [joined.signal.id] })).resolves.toEqual({
      cancelledSignalIds: [joined.signal.id],
    });
    toolGate.release();
    await wakeEnded(await wake.accepted);
  });

  it('leaves the thread to its active run when a run with read-only memory runs on it', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start, begin } = setup();
    const { stream, done } = await start();
    // A read-only run doesn't reserve the thread, so it runs beside the active run.
    const readOnly = await begin({ readOnly: true });
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBe(stream.runId);
    await readOnly.done;
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBe(stream.runId);
    const sent = agent.sendSignal({ type: 'user', contents: 'AFTER_READ_ONLY_RUN' }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    toolGate.release();
    await done;

    // The read-only run's request is the second; the active run's request after its tool is the third.
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[2], 'AFTER_READ_ONLY_RUN')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('leaves the thread to its active run when a run is prepared on it without starting', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup();
    const { stream, done } = await start();
    // prepare() takes no hold on the thread, so the prepared run is not the thread's signal run.
    const prepared = await agent.prepare('Prepared beside the run', {
      memory: { thread: scope.threadId, resource: scope.resourceId },
    });
    expect(prepared.runId).not.toBe(stream.runId);
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBe(stream.runId);
    const sent = agent.sendSignal({ type: 'user', contents: 'AFTER_PREPARE' }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    toolGate.release();
    await done;

    expect(prompts).toHaveLength(2);
    expect(occurrences(prompts[1], 'AFTER_PREPARE')).toBe(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });
});

describe('drains of a storage-backed run', () => {
  it('lets a request that already holds a signal go on thinking when the signal is announced here after its claim', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, start, thinking, thinkingHeld } = setup({ memoryStore, thinkingCall: 2 });
    const { done } = await start();
    // The insert commits; its answer, which announces the signal to the run's listeners here, waits until the
    // request after the tool claimed the row and thinks.
    const committed = gate();
    memoryStore.afterEnqueue = async () => {
      memoryStore.afterEnqueue = undefined;
      committed.release();
      await thinking.promise;
    };
    const sent = agent.sendSignal({ type: 'user', contents: 'HELD_BY_THE_REQUEST' }, scope);
    await committed.promise;
    toolGate.release();
    await expect(sent.accepted).resolves.toMatchObject({ action: 'deliver' });
    thinkingHeld.release();
    await done;

    expect(occurrences(prompts[1], 'HELD_BY_THE_REQUEST')).toBe(1);
    expect(prompts).toHaveLength(2);
  });

  it("streams a signal the loop's continuation check takes once, and asks the model once for it", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, start } = setup({ memoryStore });
    const { stream, done, chunks } = await start();
    // Sent right before the continuation check after the tool claims. The first claim is the first model
    // request's, the second the signal-drain step's.
    let sent: ReturnType<typeof agent.sendSignal> | undefined;
    memoryStore.beforeClaim = async ({ runId }) => {
      if (runId !== stream.runId || memoryStore.claimsBy(runId) !== 2) return;
      sent = agent.sendSignal({ type: 'user', contents: 'TAKEN_BY_THE_CHECK' }, scope);
      await sent.accepted;
    };
    toolGate.release();
    await done;

    expect(memoryStore.claimsOf(sent!.signal.id)).toHaveLength(1);
    expect(signalChunksOf(chunks, 'TAKEN_BY_THE_CHECK')).toHaveLength(1);
    expect(prompts).toHaveLength(2);
    expect(occurrences(prompts[1], 'TAKEN_BY_THE_CHECK')).toBe(1);
  });

  it('delivers a signal once when the claim that took it lost its answer', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, toolGate, start } = setup({ memoryStore });
    const { stream, done, chunks } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'CLAIM_ANSWER_LOST' }, scope);
    await sent.accepted;
    // The drain after the tool claims the row and then fails; the run's next claim returns it again.
    memoryStore.failClaimOf = sent.signal.id;
    toolGate.release();
    await done;

    expect(memoryStore.claimsOf(sent.signal.id).map(claim => claim.runId)).toEqual([stream.runId, stream.runId]);
    expect(prompts).toHaveLength(2);
    expect(occurrences(prompts[1], 'CLAIM_ANSWER_LOST')).toBe(1);
    expect(signalChunksOf(chunks, 'CLAIM_ANSWER_LOST')).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
  });

  it('claims and closes on a worker whose first resolution of the memory storage failed', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, mastra, storage, scope } = setup({ memoryStore });
    const runId = `worker-run-${crypto.randomUUID()}`;
    await memoryStore.saveThread({
      thread: {
        id: scope.threadId,
        resourceId: scope.resourceId,
        title: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId });
    const signal = createSignal({ type: 'user', contents: 'WAITS_FOR_THE_WORKER' });
    await memoryStore.enqueuePendingSignal({
      message: signal.toDBMessage({ threadId: scope.threadId, resourceId: scope.resourceId }),
      toRunId: runId,
    });
    // A worker holds a registry entry for the run but none of the memory its starting process resolved.
    globalRunRegistry.set(runId, {} as RunRegistryEntry);
    const input = { signalsStored: true, agentId: agent.id, state: scope };
    const getStore = storage.getStore.bind(storage);
    let failed = false;
    vi.spyOn(storage, 'getStore').mockImplementation(async (...args: Parameters<typeof storage.getStore>) => {
      if (args[0] === 'memory' && !failed) {
        failed = true;
        throw new Error('memory storage unavailable');
      }
      return getStore(...args);
    });
    try {
      const getState = async () => ({});
      // The step whose resolution failed claims nothing; the next site resolves the store again.
      await expect(storedSignalDrain({ mastra, runId, input, getState })!()).resolves.toBeUndefined();
      const drained = await storedSignalDrain({ mastra, runId, input, getState })!();
      expect(drained?.signals.map(taken => taken.id)).toEqual([signal.id]);
      await closeStoredSignalRun({ mastra, runId, input, state: drained!.state });

      expect(failed).toBe(true);
      expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBeNull();
      expect(memoryStore.calls.filter(call => call.op === 'close')).toEqual([
        { op: 'close', runId, consumedIds: [signal.id] },
      ]);
    } finally {
      globalRunRegistry.delete(runId);
    }
  });

  it('skips a row it cannot read and delivers the signal next to it', async () => {
    const memoryStore = new ObservedMemory();
    const { agent, mastra, scope, prompts, toolGate, start } = setup({ memoryStore });
    const { stream, done } = await start();
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    // A row another release wrote in a shape this one can't turn back into a signal.
    const unreadable = {
      id: crypto.randomUUID(),
      threadId: scope.threadId,
      resourceId: scope.resourceId,
      role: 'signal',
      type: 'user',
      createdAt: new Date(),
    } as unknown as MastraDBMessage;
    await expect(memoryStore.enqueuePendingSignal({ message: unreadable, toRunId: stream.runId })).resolves.toBe(
      'accepted',
    );
    const sent = agent.sendSignal({ type: 'user', contents: 'READABLE_NEIGHBOR' }, scope);
    await sent.accepted;
    toolGate.release();
    await done;

    expect(occurrences(prompts[1], 'READABLE_NEIGHBOR')).toBe(1);
    expect(memoryStore.claimsOf(unreadable.id).length).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      'Skipped a stored agent signal this version cannot read',
      expect.objectContaining({ signalId: unreadable.id }),
    );
    // Never counted as consumed, so the close gives it back to the thread instead of deleting it.
    const closes = memoryStore.calls.filter(call => call.op === 'close');
    expect(closes.some(call => call.consumedIds.includes(unreadable.id))).toBe(false);
    expect(closes.some(call => call.consumedIds.includes(sent.signal.id))).toBe(true);
    expect((await memoryStore.listPendingSignals({ threadId: scope.threadId })).map(row => row.id)).toEqual([
      unreadable.id,
    ]);
  });

  it('saves a signal in history after the assistant message it was sent during', async () => {
    const { agent, scope, toolGate, start, savedMessages } = setup();
    const { done } = await start();
    // Sent while the tool of the first assistant message runs, so it joins the transcript after that message.
    const sent = agent.sendSignal({ type: 'user', contents: 'ORDERED_SEND' }, scope);
    await sent.accepted;
    toolGate.release();
    await done;

    const saved = await savedMessages();
    const signalAt = saved.findIndex(message => message.id === sent.signal.id);
    const toolCallAt = saved.findIndex(message => JSON.stringify(message.content).includes('call-wait'));
    const answerAt = saved.findIndex(message => JSON.stringify(message.content).includes('answer 2'));
    expect(signalAt).toBeGreaterThan(toolCallAt);
    expect(toolCallAt).toBeGreaterThanOrEqual(0);
    expect(answerAt).toBeGreaterThan(signalAt);
  });
});

/** A pubsub whose next publish that `refuseOnce` picks fails, as a broker that dropped its connection does. */
class RefusingPubSub extends EventEmitterPubSub {
  refuseOnce?: (topic: string, event: Omit<Event, 'id' | 'createdAt'>) => Promise<boolean>;

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    if (this.refuseOnce && (await this.refuseOnce(topic, event))) {
      this.refuseOnce = undefined;
      throw new Error('pubsub unavailable');
    }
    return super.publish(topic, event, options);
  }
}

/** An observer model for observational memory that always reports the same observation. */
function observerModel() {
  const text = '<observations>\n* The user started a job\n</observations>';
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      finishReason: 'stop',
      usage,
      warnings: [],
      content: [{ type: 'text', text }],
    }),
    doStream: async () => ({
      warnings: [],
      stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'observation' },
        { type: 'text-delta', id: 'observation', delta: text },
        { type: 'text-end', id: 'observation' },
        { type: 'finish', finishReason: 'stop', usage },
      ]),
    }),
  });
}

describe('a storage-backed run with observational memory', () => {
  it('keeps a signal that observational memory saved in a step whose state write failed in history, without giving it to the retried step', async () => {
    const memoryStore = new ObservedMemory();
    const pubsub = new RefusingPubSub();
    const { agent, scope, prompts, toolGate, start, savedMessages } = setup({
      memoryStore,
      pubsub,
      // Buffers observations at every model request, which saves the request's messages to memory inside the
      // step. The threshold is never reached, so no observation replaces a message in the model's context.
      createMemory: memoryStorage =>
        new Memory({
          storage: memoryStorage,
          options: {
            observationalMemory: {
              enabled: true,
              observation: { model: observerModel(), messageTokens: 100_000, bufferTokens: 1 },
              reflection: { model: observerModel(), observationTokens: 100_000 },
            },
          },
        }),
    });
    const { stream, done } = await start();
    // Sent right before the model request after the tool claims, so that step takes it: the first claim is the
    // first request's, then the signal-drain step's and the continuation check's.
    let sent: ReturnType<typeof agent.sendSignal> | undefined;
    memoryStore.beforeClaim = async ({ runId }) => {
      if (runId !== stream.runId || memoryStore.claimsBy(runId) !== 3) return;
      sent = agent.sendSignal({ type: 'user', contents: 'SAVED_BEFORE_THE_STATE' }, scope);
      await sent.accepted;
    };
    // The end of the model request after the tool, which carries that step's state, fails to publish once, so
    // the step is delivered again. When it fails, memory already holds the signal as a message.
    let refused: { visible: boolean } | undefined;
    pubsub.refuseOnce = async (topic, event) => {
      if (topic !== 'workflows' || event.type !== 'workflow.step.end' || !JSON.stringify(event).includes('answer 2')) {
        return false;
      }
      refused = { visible: (await savedMessages()).some(message => message.id === sent!.signal.id) };
      return true;
    };
    toolGate.release();
    await done;

    expect(refused).toEqual({ visible: true });
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[1], 'SAVED_BEFORE_THE_STATE')).toBe(1);
    // The save made the signal a message of the thread, and the retried step's claim returns only rows
    // under the taken id, so the retry gets no copy of it.
    expect(occurrences(prompts[2], 'SAVED_BEFORE_THE_STATE')).toBe(0);
    expect((await savedMessages()).filter(message => message.id === sent!.signal.id)).toHaveLength(1);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBeNull();
    // Nothing the run claimed is left hidden: a claim by the thread's next signal run returns nothing.
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: 'next-run' });
    expect(
      await memoryStore.claimPendingSignals({ threadId: scope.threadId, runId: 'next-run', consumedIds: [] }),
    ).toEqual([]);
  });
});

describe('signals a run consumed and memory never saved', () => {
  it('leaves no row for a transient signal', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start, savedMessages } = setup();
    const { done } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'TRANSIENT_SEND', transient: true }, scope);
    await sent.accepted;
    toolGate.release();
    await done;

    expect(occurrences(prompts[1], 'TRANSIENT_SEND')).toBe(1);
    expect((await savedMessages()).some(message => message.id === sent.signal.id)).toBe(false);
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    // The run was closed, which deleted the row it consumed and never saved.
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBeNull();
    expect((memoryStore as ObservedMemory).calls.filter(call => call.op === 'close')).toContainEqual(
      expect.objectContaining({ consumedIds: [sent.signal.id] }),
    );
  });

  it('starts the next turn with a transient signal sent after the run closed, and takes it once', async () => {
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup();
    const subscription = await agent.subscribeToThread(scope);
    const { stream, done } = await start();
    // The thread's chunks of the turn after the run, until that turn finishes.
    const followUpChunks: Array<{ type: string; runId?: string }> = [];
    const followUpEnded = (async () => {
      for await (const chunk of subscription.stream as AsyncIterable<{ type: string; runId?: string }>) {
        if (chunk.runId === stream.runId) continue;
        followUpChunks.push(chunk);
        if (chunk.type === 'finish') return;
      }
    })();
    // The executing process closed the run before this send was stored, as finalize does before FINISH.
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    const sent = agent.sendSignal({ type: 'user', contents: 'TRANSIENT_AFTER_CLOSE', transient: true }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId: stream.runId });
    toolGate.release();
    await done;
    await followUpEnded;
    subscription.unsubscribe();

    // The turn starts with the signal as its input, and its first request's claim does not add it again.
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[1], 'TRANSIENT_AFTER_CLOSE')).toBe(0);
    expect(occurrences(prompts[2], 'TRANSIENT_AFTER_CLOSE')).toBe(1);
    expect(signalChunksOf(followUpChunks, 'TRANSIENT_AFTER_CLOSE')).toHaveLength(1);
    // Never saved, and its row is gone: nothing waits and nothing stays hidden for the thread's next run.
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: 'next-run' });
    expect(
      await memoryStore.claimPendingSignals({ threadId: scope.threadId, runId: 'next-run', consumedIds: [] }),
    ).toEqual([]);
  });

  // COR-1676: the stream's end releases the thread lease before the worker settles the run. The worker's ownership
  // check on the run's last event then takes the lease back, so a send in that window is refused the lease and goes to
  // the ended run, which is still the thread's signal run: the insert is accepted and nothing ever drains it.
  it.each([
    ['a pubsub inside the process', false, false],
    ['a pubsub that reaches other processes', true, false],
    ['sent from another process', true, true],
  ] as const)(
    'starts the next turn with a message sent before an ended run is settled, while it holds its lease again (%s)',
    async (_case, acrossProcesses, fromOtherProcess) => {
      const pubsub = new LeaseOwnerRecordingPubSub(acrossProcesses);
      const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
        pubsub,
        memoryStore: acrossProcesses ? new SharedObservedMemory() : new ObservedMemory(),
      });
      const { stream, done } = await start();
      const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
      toolGate.release();
      await done;
      // The settle of the run has not reached storage or the lease yet: the run is still the signal run, and its
      // worker holds the lease again.
      await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
      expect((await pubsub.acquireLease(key, endedOwner, 60_000)).acquired).toBe(true);

      const signal = { type: 'user', contents: 'SENT_BEFORE_SETTLE' } as const;
      const sent = fromOtherProcess
        ? new AgentThreadStreamRuntime().sendSignal(agent, signal, { ...scope, ifIdle: { behavior: 'wake' } }, pubsub)
        : agent.sendSignal(signal, scope);
      const accepted = await sent.accepted;
      // A process that saw the run end starts the next turn itself, and says so. Acknowledging delivery to the
      // ended run would tell callers that retry undelivered input after the run ends to send it again.
      if (!fromOtherProcess) expect(accepted).toMatchObject({ action: 'wake' });
      expect(accepted).not.toMatchObject({ action: 'wake', runId: stream.runId });
      // The settle lands: it closes the run's signals and releases the lease it held.
      await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
      await pubsub.releaseLease(key, endedOwner);

      await vi.waitFor(() => expect(prompts).toHaveLength(3));
      expect(occurrences(prompts[2], 'SENT_BEFORE_SETTLE')).toBe(1);
    },
  );

  // The run's process keeps listening for messages forwarded to it for as long as its worker holds the lease, even when
  // the settle takes longer than one lease TTL.
  it('starts the next turn with a message sent from another process while a slow settle keeps the ended run on its lease', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
      pubsub,
      memoryStore: new SharedObservedMemory(),
    });
    const { stream, done } = await start();
    const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
    // The worker's release of the run's lease waits until the test lets the settle land.
    let settle!: () => void;
    const settled = new Promise<void>(resolve => (settle = resolve));
    const release = pubsub.releaseLease.bind(pubsub);
    vi.spyOn(pubsub, 'releaseLease').mockImplementation(async (leaseKey, owner) =>
      owner === endedOwner ? (await settled, release(leaseKey, owner)) : release(leaseKey, owner),
    );
    toolGate.release();
    await done;
    // As in the tests above, the run is still the thread's signal run until the settle lands.
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
    await vi.advanceTimersByTimeAsync(2 * AGENT_THREAD_LEASE_TTL_MS + 100);
    expect(await pubsub.getLeaseOwner(key)).toBe(endedOwner);

    const sent = new AgentThreadStreamRuntime().sendSignal(
      agent,
      { type: 'user', contents: 'SENT_DURING_SLOW_SETTLE' },
      { ...scope, ifIdle: { behavior: 'wake' } },
      pubsub,
    );
    await sent.accepted;
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    settle();

    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(occurrences(prompts[2], 'SENT_DURING_SLOW_SETTLE')).toBe(1);
    vi.useRealTimers();
  });

  // A lease read that fails or doesn't answer is no proof the worker let the lease go, so the process keeps listening.
  it.each(['fails', 'does not answer'] as const)(
    'starts the next turn with a message sent from another process after a lease read during a slow settle %s',
    async readOutcome => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const pubsub = new LeaseOwnerRecordingPubSub(true);
      const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
        pubsub,
        memoryStore: new SharedObservedMemory(),
      });
      const { stream, done } = await start();
      const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
      let settle!: () => void;
      const settled = new Promise<void>(resolve => (settle = resolve));
      const release = pubsub.releaseLease.bind(pubsub);
      vi.spyOn(pubsub, 'releaseLease').mockImplementation(async (leaseKey, owner) =>
        owner === endedOwner ? (await settled, release(leaseKey, owner)) : release(leaseKey, owner),
      );
      toolGate.release();
      await done;
      await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
      const read = pubsub.getLeaseOwner.bind(pubsub);
      let readReached!: () => void;
      const retentionRead = new Promise<void>(resolve => (readReached = resolve));
      const failingRead = vi.spyOn(pubsub, 'getLeaseOwner').mockImplementation(async () => {
        readReached();
        return readOutcome === 'fails' ? Promise.reject(new Error('lease backend unavailable')) : new Promise(() => {});
      });
      await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_TTL_MS);
      await retentionRead;
      // Past the read's deadline, so the check has decided before the message is sent.
      await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_RENEW_INTERVAL_MS + 100);
      failingRead.mockImplementation(read);
      expect(await pubsub.getLeaseOwner(key)).toBe(endedOwner);

      const sent = new AgentThreadStreamRuntime().sendSignal(
        agent,
        { type: 'user', contents: 'SENT_AFTER_FAILED_READ' },
        { ...scope, ifIdle: { behavior: 'wake' } },
        pubsub,
      );
      await sent.accepted;
      await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
      settle();

      await vi.waitFor(() => expect(prompts).toHaveLength(3));
      expect(occurrences(prompts[2], 'SENT_AFTER_FAILED_READ')).toBe(1);
      vi.useRealTimers();
    },
  );

  // While storage shows a live execution claim, the run's worker can take the lease back even after it was free.
  it('starts the next turn with a message sent from another process when the worker takes the lease back after it was free', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { agent, memoryStore, storage, scope, prompts, toolGate, start } = setup({
      pubsub,
      memoryStore: new SharedObservedMemory(),
    });
    const { stream, done } = await start();
    const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
    toolGate.release();
    await done;
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
    const workflows = (await storage.getStore('workflows'))!;
    const claim = await workflows.claimRunOwnership({
      runId: stream.runId,
      ownerId: 'worker',
      leaseMs: 10 * AGENT_THREAD_LEASE_TTL_MS,
      force: true,
    });
    expect(claim.acquired).toBe(true);
    await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_TTL_MS + 100);
    expect(await pubsub.getLeaseOwner(key)).toBeUndefined();
    expect((await pubsub.acquireLease(key, endedOwner, 60_000)).acquired).toBe(true);

    const sent = new AgentThreadStreamRuntime().sendSignal(
      agent,
      { type: 'user', contents: 'SENT_AFTER_RECLAIM' },
      { ...scope, ifIdle: { behavior: 'wake' } },
      pubsub,
    );
    await sent.accepted;
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    await pubsub.releaseLease(key, endedOwner);

    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(occurrences(prompts[2], 'SENT_AFTER_RECLAIM')).toBe(1);
    vi.useRealTimers();
  });

  it('starts the next turn with a message sent from another process when the worker takes the lease back after another owner held it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { agent, memoryStore, storage, scope, prompts, toolGate, start } = setup({
      pubsub,
      memoryStore: new SharedObservedMemory(),
    });
    const { stream, done } = await start();
    const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
    toolGate.release();
    await done;
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
    const workflows = (await storage.getStore('workflows'))!;
    expect(
      (
        await workflows.claimRunOwnership({
          runId: stream.runId,
          ownerId: 'worker',
          leaseMs: 10 * AGENT_THREAD_LEASE_TTL_MS,
          force: true,
        })
      ).acquired,
    ).toBe(true);
    // Another owner holds the lease when the process checks, and lets it go before the worker takes it back.
    expect((await pubsub.acquireLease(key, 'another-owner', 60_000)).acquired).toBe(true);
    await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_TTL_MS + 100);
    await pubsub.releaseLease(key, 'another-owner');
    expect((await pubsub.acquireLease(key, endedOwner, 60_000)).acquired).toBe(true);

    const sent = new AgentThreadStreamRuntime().sendSignal(
      agent,
      { type: 'user', contents: 'SENT_AFTER_OTHER_OWNER' },
      { ...scope, ifIdle: { behavior: 'wake' } },
      pubsub,
    );
    await sent.accepted;
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    await pubsub.releaseLease(key, endedOwner);

    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(occurrences(prompts[2], 'SENT_AFTER_OTHER_OWNER')).toBe(1);
    vi.useRealTimers();
  });

  it('stops listening for an ended run once its lease is free, after a lease read that did not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { scope, toolGate, start } = setup({ pubsub, memoryStore: new SharedObservedMemory() });
    const { done } = await start();
    const [key] = pubsub.threadLeaseOf(scope.threadId);
    toolGate.release();
    await done;
    const read = pubsub.getLeaseOwner.bind(pubsub);
    let readReached!: () => void;
    const retentionRead = new Promise<void>(resolve => (readReached = resolve));
    vi.spyOn(pubsub, 'getLeaseOwner')
      .mockImplementationOnce(() => (readReached(), new Promise(() => {})))
      .mockImplementation(read);
    const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
    const stoppedListening = () =>
      unsubscribe.mock.calls.some(([topic]) => topic === agentThreadStreamTopicForKey(key));

    await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_TTL_MS);
    await retentionRead;
    // The unanswered read proves nothing, so the process keeps listening past its deadline.
    await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_RENEW_INTERVAL_MS + 100);
    expect(stoppedListening()).toBe(false);
    // The next check reads a free lease and no execution claim.
    await vi.advanceTimersByTimeAsync(AGENT_THREAD_LEASE_TTL_MS);
    expect(stoppedListening()).toBe(true);
    vi.useRealTimers();
  });

  // The worker can release the lease between the refused acquisition and the takeover; the lease is then free.
  it('starts the next turn when the ended run releases its lease just before the takeover', async () => {
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
      pubsub,
      memoryStore: new SharedObservedMemory(),
    });
    const { stream, done } = await start();
    const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
    toolGate.release();
    await done;
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
    expect((await pubsub.acquireLease(key, endedOwner, 60_000)).acquired).toBe(true);
    const transfer = pubsub.transferLease.bind(pubsub);
    vi.spyOn(pubsub, 'transferLease').mockImplementationOnce(async (...args) => {
      await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
      await pubsub.releaseLease(key, endedOwner);
      return transfer(...args);
    });

    const sent = agent.sendSignal({ type: 'user', contents: 'SENT_AT_RELEASE' }, scope);
    expect(await sent.accepted).toMatchObject({ action: 'wake' });

    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(occurrences(prompts[2], 'SENT_AT_RELEASE')).toBe(1);
  });

  it('reports the thread blocked when the retry after a failed takeover cannot name the lease holder', async () => {
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
      pubsub,
      memoryStore: new SharedObservedMemory(),
    });
    const { stream, done } = await start();
    const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
    toolGate.release();
    await done;
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
    expect((await pubsub.acquireLease(key, endedOwner, 60_000)).acquired).toBe(true);
    const acquire = pubsub.acquireLease.bind(pubsub);
    let transferred = false;
    vi.spyOn(pubsub, 'transferLease').mockImplementationOnce(async () => ((transferred = true), false));
    vi.spyOn(pubsub, 'acquireLease').mockImplementation(async (...args) =>
      transferred ? { acquired: false } : acquire(...args),
    );

    const sent = agent.sendSignal({ type: 'user', contents: 'SENT_WITH_NO_HOLDER' }, scope);

    expect(await sent.accepted).toMatchObject({ action: 'blocked', reason: 'thread-blocked' });
    expect(prompts).toHaveLength(2);
  });

  it('starts the next turn in the claimed owner for a message sent while the ended run holds its lease again', async () => {
    const pubsub = new LeaseOwnerRecordingPubSub(true);
    const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
      pubsub,
      memoryStore: new SharedObservedMemory(),
    });
    const streamOptions = { memory: { thread: scope.threadId, resource: scope.resourceId } };
    const claim = await agent.claimThreadOwnership({ ...scope, streamOptions });
    expect(claim.claimed).toBe(true);
    const { stream, done } = await start();
    const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
    toolGate.release();
    await done;
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
    expect((await pubsub.acquireLease(key, endedOwner, 60_000)).acquired).toBe(true);

    const sent = agent.sendSignal(
      { type: 'user', contents: 'SENT_TO_CLAIMED_OWNER' },
      { ...scope, ifIdle: { behavior: 'wake', requireClaimedOwner: true, streamOptions } },
    );
    expect(await sent.accepted).toMatchObject({ action: 'wake' });
    await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: stream.runId, consumedIds: [] });
    await pubsub.releaseLease(key, endedOwner);

    await vi.waitFor(() => expect(prompts).toHaveLength(3));
    expect(occurrences(prompts[2], 'SENT_TO_CLAIMED_OWNER')).toBe(1);
    claim.unsubscribe();
  });

  // Only a run whose lease carries its execution generation can be taken over by a newer one.
  it.each([
    ['a pubsub that reaches other processes', true, false],
    ['sent from another process', true, true],
  ] as const)(
    'leaves the thread lease with a newer generation that took an ended run over, for a message sent before the settle (%s)',
    async (_case, acrossProcesses, fromOtherProcess) => {
      const pubsub = new LeaseOwnerRecordingPubSub(acrossProcesses);
      const { agent, memoryStore, scope, prompts, toolGate, start } = setup({
        pubsub,
        memoryStore: acrossProcesses ? new SharedObservedMemory() : new ObservedMemory(),
      });
      const { stream, done } = await start();
      const [key, endedOwner] = pubsub.threadLeaseOf(scope.threadId);
      toolGate.release();
      await done;
      // Recovery took the run over under a newer generation and holds its lease.
      const [runId, kind, generation] = JSON.parse(endedOwner.slice(endedOwner.indexOf('[')));
      expect(kind).toBe('generation');
      const successorOwner = `${endedOwner.slice(0, endedOwner.indexOf('['))}${JSON.stringify([runId, kind, generation + 1])}`;
      await memoryStore.setSignalRun({ threadId: scope.threadId, runId: stream.runId });
      expect((await pubsub.acquireLease(key, successorOwner, 60_000)).acquired).toBe(true);

      const signal = { type: 'user', contents: 'SENT_TO_TAKEN_OVER_RUN' } as const;
      const sent = fromOtherProcess
        ? new AgentThreadStreamRuntime().sendSignal(agent, signal, { ...scope, ifIdle: { behavior: 'wake' } }, pubsub)
        : agent.sendSignal(signal, scope);
      expect(await sent.accepted).toMatchObject({ action: 'deliver', runId: stream.runId });
      await new Promise(resolve => setTimeout(resolve, 200));

      expect(await pubsub.getLeaseOwner(key)).toBe(successorOwner);
      expect(prompts).toHaveLength(2);
    },
  );

  it.each([
    // The process that started the run settles it from the workflow's result.
    ['a pubsub inside the process', () => ({ memoryStore: new ObservedMemory(), pubsub: new EventEmitterPubSub() })],
    // The process's worker settles it from the failure event, as any worker does.
    [
      'a pubsub that reaches other processes',
      () => ({ memoryStore: new SharedObservedMemory(), pubsub: new BrokerLikePubSub() }),
    ],
  ] as const)(
    'closes a run that failed in the process that started it once, with what it consumed (%s)',
    async (_case, options) => {
      const { memoryStore, pubsub } = options();
      const { agent, scope, prompts, toolGate, start, afterFollowUps, savedMessages } = setup({
        memoryStore,
        pubsub,
        stopWhen: () => {
          throw new Error('stop condition failed');
        },
      });
      const { stream, done } = await start();
      // Taken by the drain after the tool, then the stop condition fails the run.
      const consumed = agent.sendSignal({ type: 'user', contents: 'CONSUMED_BEFORE_FAILURE' }, scope);
      await consumed.accepted;
      const followUpsDone = afterFollowUps();
      toolGate.release();
      await expect(done).rejects.toThrow('stop condition failed');
      await followUpsDone;

      expect(memoryStore.calls.filter(call => call.op === 'close' && call.runId === stream.runId)).toEqual([
        { op: 'close', runId: stream.runId, consumedIds: [consumed.signal.id] },
      ]);
      // The failed run's transcript was never saved, so the close deleted the row it took: no turn repeats it.
      expect(prompts.filter(prompt => !textOf(prompt).includes(BARRIER)).slice(1)).toEqual([]);
      expect((await savedMessages()).some(message => message.id === consumed.signal.id)).toBe(false);
      expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
      expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).not.toBe(stream.runId);
      // Nothing the run claimed is left hidden: a claim by the thread's next signal run returns nothing.
      await memoryStore.setSignalRun({ threadId: scope.threadId, runId: 'later-run' });
      expect(
        await memoryStore.claimPendingSignals({ threadId: scope.threadId, runId: 'later-run', consumedIds: [] }),
      ).toEqual([]);
    },
  );
});

describe('a run whose total deadline fires in the process that executes its steps', () => {
  it('closes with the signals of the transcript it saves: saved ones stay messages, a transient one leaves no row', async () => {
    const deadline = holdDeadline();
    const memoryStore = new ObservedMemory();
    const { agent, scope, prompts, promptsReached, toolGate, start, savedMessages } = setup({
      memoryStore,
      hangingCall: 2,
      totalMs: HELD_DEADLINE_MS,
    });
    const { stream, done } = await start();
    // Both are taken by the drain after the tool, so they are in the transcript the deadline saves.
    const saved = agent.sendSignal({ type: 'user', contents: 'SAVED_BY_THE_DEADLINE' }, scope);
    await saved.accepted;
    const transient = agent.sendSignal({ type: 'user', contents: 'TRANSIENT_AT_DEADLINE', transient: true }, scope);
    await transient.accepted;
    // Sent right before the claim of the model request the deadline cuts off: the first claim is the first
    // request's, then the signal-drain step's and the continuation check's.
    let late: ReturnType<typeof agent.sendSignal> | undefined;
    memoryStore.beforeClaim = async ({ runId }) => {
      if (runId !== stream.runId || memoryStore.claimsBy(runId) !== 3) return;
      late = agent.sendSignal({ type: 'user', contents: 'TAKEN_BY_THE_CUT_OFF_REQUEST' }, scope);
      await late.accepted;
    };
    toolGate.release();
    // The request after the tool holds the signals and runs until the deadline aborts it.
    await promptsReached(2);
    deadline.elapse();
    await expect(done).rejects.toMatchObject({ name: 'MastraTimeoutError' });

    expect(occurrences(prompts[1], 'SAVED_BY_THE_DEADLINE')).toBe(1);
    expect(occurrences(prompts[1], 'TRANSIENT_AT_DEADLINE')).toBe(1);
    expect(occurrences(prompts[1], 'TAKEN_BY_THE_CUT_OFF_REQUEST')).toBe(1);
    const close = memoryStore.calls.filter(call => call.op === 'close' && call.runId === stream.runId);
    expect(close).toHaveLength(1);
    // The deadline saves the cut-off request's transcript: both signals it holds stay messages, once each, and
    // the transient one leaves no row.
    const messages = await savedMessages();
    expect(messages.filter(message => message.id === saved.signal.id)).toHaveLength(1);
    expect(messages.filter(message => message.id === late!.signal.id)).toHaveLength(1);
    expect(messages.some(message => message.id === transient.signal.id)).toBe(false);
    expect(close[0]).toEqual({
      op: 'close',
      runId: stream.runId,
      consumedIds: expect.arrayContaining([saved.signal.id, transient.signal.id, late!.signal.id]),
    });
    expect(await memoryStore.listPendingSignals({ threadId: scope.threadId })).toEqual([]);
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).toBeNull();
    // Nothing the run claimed is left hidden: a claim by the thread's next signal run returns nothing.
    await memoryStore.setSignalRun({ threadId: scope.threadId, runId: 'next-run' });
    expect(
      await memoryStore.claimPendingSignals({ threadId: scope.threadId, runId: 'next-run', consumedIds: [] }),
    ).toEqual([]);
  });
});

describe('a parked run that is aborted', () => {
  it.each(['acknowledged abort', 'stream abort', 'subscription abort', 'abort requested by another process'] as const)(
    "closes it with the signal it took, and a signal pending for it is the thread's next turn (%s)",
    async path => {
      const memoryStore = new ObservedMemory();
      const { agent, mastra, scope, prompts, promptsReached, toolGate, start } = setup({ memoryStore, park: true });
      // The run is parked once its workflow saved the suspension, which it announces on the workflows topic.
      const suspended = gate();
      let runId: string | undefined;
      await mastra.pubsub.subscribe('workflows', event => {
        if (event.type === 'workflow.suspend' && event.runId === runId) suspended.release();
      });
      const { stream } = await start();
      runId = stream.runId;
      // Sent right before the model request after the tool claims: the first claim is the first request's, then
      // the signal-drain step's and the continuation check's.
      let taken: ReturnType<typeof agent.sendSignal> | undefined;
      memoryStore.beforeClaim = async ({ runId: claiming }) => {
        if (claiming !== stream.runId || memoryStore.claimsBy(claiming) !== 3) return;
        taken = agent.sendSignal({ type: 'user', contents: 'TAKEN_BEFORE_PARKING' }, scope);
        await taken.accepted;
      };
      toolGate.release();
      await stream.output.suspendPayload;
      await suspended.promise;
      expect(occurrences(prompts[1], 'TAKEN_BEFORE_PARKING')).toBe(1);

      const pending = agent.sendSignal({ type: 'user', contents: 'PENDING_WHILE_PARKED' }, scope);
      await expect(pending.accepted).resolves.toMatchObject({ action: 'deliver', runId: stream.runId });
      if (path === 'acknowledged abort') await agent.__abortRunAcknowledged(stream.runId);
      else if (path === 'stream abort') expect(agent.abortRunStream(stream.runId)).toBe(true);
      else if (path === 'subscription abort') {
        const subscription = await agent.subscribeToThread(scope);
        expect(subscription.abort()).toBe(true);
        subscription.unsubscribe();
      }
      // The request a process that does not hold the run publishes on the thread, as its thread abort does.
      else await agentThreadStreamRuntime.requestThreadRunAbort(agent.getPubSub(), scope, stream.runId);
      await promptsReached(3);

      expect(occurrences(prompts[2], 'PENDING_WHILE_PARKED')).toBe(1);
      expect(occurrences(prompts[2], 'TAKEN_BEFORE_PARKING')).toBe(1);
      expect(
        memoryStore.calls.some(
          call => call.op === 'claim' && call.runId !== stream.runId && call.ids.includes(taken!.signal.id),
        ),
      ).toBe(false);
      expect(memoryStore.calls).toContainEqual({
        op: 'close',
        runId: stream.runId,
        consumedIds: [taken!.signal.id],
      });
      expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).not.toBe(stream.runId);
    },
  );

  it("closes the run of an agent running with a delegating agent's memory with the signal it took", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, mastra, scope, prompts, promptsReached, toolGate, start } = setup({
      memoryStore,
      park: true,
      inheritMemory: true,
    });
    const suspended = gate();
    let runId: string | undefined;
    await mastra.pubsub.subscribe('workflows', event => {
      if (event.type === 'workflow.suspend' && event.runId === runId) suspended.release();
    });
    const { stream } = await start();
    runId = stream.runId;
    let taken: ReturnType<typeof agent.sendSignal> | undefined;
    memoryStore.beforeClaim = async ({ runId: claiming }) => {
      if (claiming !== stream.runId || memoryStore.claimsBy(claiming) !== 3) return;
      taken = agent.sendSignal({ type: 'user', contents: 'TAKEN_BEFORE_PARKING', transient: true }, scope);
      await taken.accepted;
    };
    toolGate.release();
    await stream.output.suspendPayload;
    await suspended.promise;
    // Its signals were kept in the store the delegating agent's memory reads.
    expect(occurrences(prompts[1], 'TAKEN_BEFORE_PARKING')).toBe(1);
    expect(memoryStore.claimsOf(taken!.signal.id)).toHaveLength(1);

    // The thread's next turn starts with this once the aborted run's close settled.
    const pending = agent.sendSignal({ type: 'user', contents: 'PENDING_WHILE_PARKED' }, scope);
    await expect(pending.accepted).resolves.toMatchObject({ action: 'deliver', runId: stream.runId });
    expect(agent.abortRunStream(stream.runId)).toBe(true);
    await promptsReached(3);

    expect(memoryStore.calls).toContainEqual({ op: 'close', runId: stream.runId, consumedIds: [taken!.signal.id] });
    // The close deleted the transient signal the run consumed, so the next turn does not get it again.
    expect(occurrences(prompts[2], 'PENDING_WHILE_PARKED')).toBe(1);
    expect(occurrences(prompts[2], 'TAKEN_BEFORE_PARKING')).toBe(0);
  });

  it("starts the thread's next turn with a signal pending for it before its lease release landed", async () => {
    const memoryStore = new SharedObservedMemory();
    const pubsub = new HeldReleasePubSub();
    const { agent, mastra, scope, prompts, promptsReached, toolGate, start } = setup({
      memoryStore,
      pubsub,
      park: true,
    });
    pubsub.holdReleaseOf = scope.threadId;
    const suspended = gate();
    let runId: string | undefined;
    await mastra.pubsub.subscribe('workflows', event => {
      if (event.type === 'workflow.suspend' && event.runId === runId) suspended.release();
    });
    const { stream } = await start();
    runId = stream.runId;
    toolGate.release();
    await stream.output.suspendPayload;
    await suspended.promise;

    const pending = agent.sendSignal({ type: 'user', contents: 'PENDING_ON_THE_ABORTED_RUN' }, scope);
    await expect(pending.accepted).resolves.toMatchObject({ action: 'deliver', runId: stream.runId });
    expect(agent.abortRunStream(stream.runId)).toBe(true);
    // The aborted run's release of the thread lease has not landed; the next turn takes the lease over from it.
    await pubsub.releaseReached.promise;
    await promptsReached(3);
    pubsub.releaseHeld.release();

    expect(occurrences(prompts[1], 'PENDING_ON_THE_ABORTED_RUN')).toBe(0);
    expect(occurrences(prompts[2], 'PENDING_ON_THE_ABORTED_RUN')).toBe(1);
  });
});

describe('a parked run resumed in the process that parked it', () => {
  it.each([
    ['a pubsub inside the process', () => new EventEmitterPubSub()],
    ['a pubsub that reaches other processes', () => new BrokerLikePubSub()],
  ])('is closed once with the signal it took when it fails after the resume (%s)', async (_case, createPubSub) => {
    const memoryStore = new ObservedMemory();
    let failAfterResume = false;
    const { agent, mastra, scope, prompts, toolGate, start, afterFollowUps, savedMessages } = setup({
      memoryStore,
      pubsub: createPubSub(),
      park: true,
      stopWhen: () => {
        if (failAfterResume) throw new Error('stop condition failed after the resume');
        return false;
      },
    });
    const suspended = gate();
    let runId: string | undefined;
    await mastra.pubsub.subscribe('workflows', event => {
      if (event.type === 'workflow.suspend' && event.runId === runId) suspended.release();
    });
    const { stream, done } = await start();
    runId = stream.runId;
    toolGate.release();
    await stream.output.suspendPayload;
    await suspended.promise;

    // Pending while the run is parked; the resumed run's drain after the approved tool takes it, then it fails.
    const sent = agent.sendSignal({ type: 'user', contents: 'TAKEN_BY_THE_RESUMED_RUN' }, scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId });
    failAfterResume = true;
    const resumed = await agent.approveToolCall({ runId, toolCallId: 'call-confirm' });
    await expect(
      (async () => {
        for await (const chunk of resumed.fullStream) {
          if (chunk.type === 'error') throw (chunk as { payload?: { error?: unknown } }).payload?.error;
        }
      })(),
    ).rejects.toThrow('stop condition failed after the resume');
    // The run's first stream continues across the suspension and reports the failure too.
    await expect(done).rejects.toThrow('stop condition failed after the resume');
    await afterFollowUps();

    expect(memoryStore.claimsOf(sent.signal.id).map(claim => claim.runId)).toEqual([runId]);
    expect(memoryStore.calls.filter(call => call.op === 'close' && call.runId === runId)).toEqual([
      { op: 'close', runId, consumedIds: [sent.signal.id] },
    ]);
    // Never saved, so the close deleted its row: no later turn repeats it.
    expect(
      prompts
        .filter(prompt => !textOf(prompt).includes(BARRIER))
        .some(prompt => textOf(prompt).includes('TAKEN_BY_THE_RESUMED_RUN')),
    ).toBe(false);
    expect((await savedMessages()).some(message => message.id === sent.signal.id)).toBe(false);
    expect(await memoryStore.getSignalRun({ threadId: scope.threadId })).not.toBe(runId);
  });
});

describe('a run started on a thread whose run of the same agent is parked', () => {
  it("becomes the thread's signal run, and the parked run, resumed afterwards, takes nothing", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, mastra, scope, prompts, toolGate, start, begin, afterFollowUps } = setup({
      memoryStore,
      park: true,
    });
    const suspended = gate();
    let parkedRunId: string | undefined;
    await mastra.pubsub.subscribe('workflows', event => {
      if (event.type === 'workflow.suspend' && event.runId === parkedRunId) suspended.release();
    });
    const parked = await start();
    parkedRunId = parked.stream.runId;
    toolGate.release();
    await parked.stream.output.suspendPayload;
    await suspended.promise;

    // Sent once the new run claims for its first model request, so it is sent while that run is running.
    let duringNewRun: ReturnType<typeof agent.sendSignal> | undefined;
    memoryStore.beforeClaim = async ({ runId }) => {
      if (runId === parkedRunId || duringNewRun) return;
      duringNewRun = agent.sendSignal({ type: 'user', contents: 'SENT_TO_THE_NEW_RUN' }, scope);
      await duringNewRun.accepted;
    };
    const next = await begin();
    await next.done;
    expect(duringNewRun).toBeDefined();
    await expect(duringNewRun!.accepted).resolves.toEqual({ action: 'deliver', runId: next.stream.runId });
    expect(memoryStore.calls).toContainEqual({
      op: 'enqueue',
      id: duringNewRun!.signal.id,
      toRunId: next.stream.runId,
    });
    expect(occurrences(prompts[2], 'SENT_TO_THE_NEW_RUN')).toBe(1);

    // The parked run is no longer the thread's signal run: a send to it while it runs again is kept for the
    // thread's next turn.
    let duringResume: ReturnType<typeof agent.sendSignal> | undefined;
    memoryStore.beforeClaim = async ({ runId }) => {
      if (runId !== parkedRunId || duringResume) return;
      duringResume = agent.sendSignal({ type: 'user', contents: 'SENT_TO_THE_RESUMED_RUN' }, scope);
      await duringResume.accepted;
    };
    const resumed = await agent.approveToolCall({ runId: parkedRunId, toolCallId: 'call-confirm' });
    const followUpsDone = afterFollowUps();
    await resumed.consumeStream();
    await followUpsDone;

    expect(duringResume).toBeDefined();
    await expect(duringResume!.accepted).resolves.toEqual({ action: 'deliver', runId: parkedRunId });
    expect(memoryStore.calls.filter(call => call.op === 'enqueue' && call.id === duringResume!.signal.id)).toEqual([
      { op: 'enqueue', id: duringResume!.signal.id, toRunId: parkedRunId },
      { op: 'enqueue', id: duringResume!.signal.id },
    ]);
    const resumedClaims = memoryStore.calls.filter(call => call.op === 'claim' && call.runId === parkedRunId);
    expect(resumedClaims.length).toBeGreaterThan(0);
    expect(resumedClaims.every(call => call.op === 'claim' && call.ids.length === 0)).toBe(true);
    // The resumed run's model request doesn't have it; the thread's next turn has it once.
    const afterResume = prompts.slice(3).filter(prompt => !textOf(prompt).includes(BARRIER));
    expect(afterResume.map(prompt => occurrences(prompt, 'SENT_TO_THE_RESUMED_RUN'))).toEqual([0, 1]);
  });

  // A queueMessage from another process reaches this one addressed to the parked run, the one it last saw hold the
  // thread, while the new run is in flight.
  it.each([
    ['signals kept in this process', () => new NoPendingSignalsMemory()],
    ['signals kept in memory storage', () => new ObservedMemory()],
  ])(
    'starts a turn after the new run with a message queued for the parked run, without joining the new run (%s)',
    async (_case, createMemoryStore) => {
      const memoryStore = createMemoryStore();
      const {
        agent,
        mastra,
        scope,
        prompts,
        promptRunIds,
        promptsReached,
        toolGate,
        thinking,
        thinkingHeld,
        start,
        begin,
        afterFollowUps,
      } = setup({ memoryStore, park: true, thinkingCall: 3 });
      const suspended = gate();
      let parkedRunId: string | undefined;
      await mastra.pubsub.subscribe('workflows', event => {
        if (event.type === 'workflow.suspend' && event.runId === parkedRunId) suspended.release();
      });
      const parked = await start();
      parkedRunId = parked.stream.runId;
      toolGate.release();
      await parked.stream.output.suspendPayload;
      await suspended.promise;

      const next = await begin();
      await thinking.promise;
      const signal = createSignal({ type: 'user', contents: 'QUEUED_FOR_THE_PARKED_RUN' });
      const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
      // Handled once the sender is told it was taken, or once it is stored for the thread's next run.
      const handled = gate();
      await agent.getPubSub().subscribe(topic, event => {
        const data = event.data as { type?: string; signalId?: string };
        if (data?.type === 'user-message-admitted' && data.signalId === signal.id) handled.release();
      });
      if (memoryStore instanceof ObservedMemory) {
        memoryStore.afterEnqueue = async message => {
          const last = memoryStore.calls.findLast(call => call.op === 'enqueue' && call.id === message.id);
          if (message.id === signal.id && last?.op === 'enqueue' && !last.toRunId) handled.release();
        };
      }
      await agent.getPubSub().publish(topic, {
        type: 'signal-enqueued',
        runId: parkedRunId,
        data: { type: 'signal-enqueued', runId: parkedRunId, signal, sourceId: 'other-process', queued: true },
      });
      await handled.promise;
      thinkingHeld.release();
      await next.done;
      // The barrier is queued once a fourth request started, so it waits behind the queued message's turn instead of
      // racing its start.
      await promptsReached(4);
      await afterFollowUps();

      const newRunId = next.stream.runId;
      const newRunPrompts = prompts.filter((_, index) => promptRunIds[index] === newRunId);
      expect(newRunPrompts.length).toBeGreaterThan(0);
      expect(newRunPrompts.map(prompt => occurrences(prompt, 'QUEUED_FOR_THE_PARKED_RUN'))).toEqual(
        newRunPrompts.map(() => 0),
      );
      const withSignal = prompts.flatMap((prompt, index) =>
        !textOf(prompt).includes(BARRIER) && occurrences(prompt, 'QUEUED_FOR_THE_PARKED_RUN') > 0
          ? [{ runId: promptRunIds[index], occurrences: occurrences(prompt, 'QUEUED_FOR_THE_PARKED_RUN') }]
          : [],
      );
      expect(withSignal.map(prompt => prompt.occurrences)).toEqual([1]);
      // A turn of its own, started after the new run ended.
      expect([newRunId, parkedRunId, undefined]).not.toContain(withSignal[0]!.runId);
      if (memoryStore instanceof ObservedMemory) {
        // A queued row behind the new run, not a pending row left for the thread's next turn.
        expect(memoryStore.calls.filter(call => call.op === 'enqueue' && call.id === signal.id)).toEqual([
          { op: 'enqueue', id: signal.id, toRunId: newRunId },
        ]);
      }
    },
  );

  it("tells the sender of a message queued for the parked run that it was taken when the new run's signals closed before it was stored", async () => {
    const memoryStore = new ObservedMemory();
    const { agent, mastra, scope, prompts, promptsReached, toolGate, thinking, thinkingHeld, start, begin } = setup({
      memoryStore,
      park: true,
      thinkingCall: 3,
    });
    const suspended = gate();
    let parkedRunId: string | undefined;
    await mastra.pubsub.subscribe('workflows', event => {
      if (event.type === 'workflow.suspend' && event.runId === parkedRunId) suspended.release();
    });
    const parked = await start();
    parkedRunId = parked.stream.runId;
    toolGate.release();
    await parked.stream.output.suspendPayload;
    await suspended.promise;

    const next = await begin();
    const newRunId = next.stream.runId;
    await thinking.promise;
    const signal = createSignal({ type: 'user', contents: 'QUEUED_AS_THE_NEW_RUN_CLOSED' });
    const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
    const events: Array<Record<string, any>> = [];
    // The row is presented under the run that closed once it is stored as the thread's next turn.
    const leftoverPresented = gate();
    await agent.getPubSub().subscribe(topic, event => {
      const data = event.data as Record<string, any>;
      events.push(data);
      if (data?.type === 'user-message-presentation' && data.runId === newRunId && data.chunk?.data?.id === signal.id) {
        leftoverPresented.release();
      }
    });
    // The new run's signals close just before the forwarded insert reaches the store.
    memoryStore.beforeEnqueue = async (message, toRunId) => {
      if (message.id === signal.id && toRunId === newRunId) {
        await memoryStore.closeSignalRun({ threadId: scope.threadId, runId: newRunId, consumedIds: [] });
      }
    };
    let pendingWhenStored: string[] = [];
    memoryStore.afterEnqueue = async message => {
      if (message.id !== signal.id) return;
      pendingWhenStored = (await memoryStore.listPendingSignals({ threadId: scope.threadId })).map(row => row.id);
    };
    await agent.getPubSub().publish(topic, {
      type: 'signal-enqueued',
      runId: parkedRunId,
      data: { type: 'signal-enqueued', runId: parkedRunId, signal, sourceId: 'other-process', queued: true },
    });
    await leftoverPresented.promise;
    thinkingHeld.release();
    await next.done;
    // The thread's next turn, started with the row once the new run ended.
    await promptsReached(4);

    expect(memoryStore.calls.filter(call => call.op === 'enqueue' && call.id === signal.id)).toEqual([
      { op: 'enqueue', id: signal.id, toRunId: newRunId },
      { op: 'enqueue', id: signal.id },
    ]);
    expect(pendingWhenStored).toContain(signal.id);
    // One announcement that settles the sender, which holds its copy under the run it forwarded to.
    const settling = events.filter(
      data =>
        (data?.type === 'user-message-admitted' && data.signalId === signal.id && data.admittedRunId === parkedRunId) ||
        (data?.type === 'user-message-presentation' &&
          data.runId === parkedRunId &&
          data.chunk?.data?.id === signal.id &&
          data.chunk.data.metadata?.status === 'pending'),
    );
    expect(settling.map(data => data.type)).toEqual(['user-message-admitted']);
    expect(occurrences(prompts[3], 'QUEUED_AS_THE_NEW_RUN_CLOSED')).toBe(1);
  });
});

describe('messages another process queued behind a run in flight', () => {
  // Rows queued behind a storage-backed run all become pending when it ends: the follow-up starts with the oldest and
  // its first model request claims the rest. A run that keeps its signals in this process starts one turn per message.
  it.each([
    ['signals kept in memory storage', () => new ObservedMemory(), 1],
    ['signals kept in this process', () => new NoPendingSignalsMemory(), 2],
  ] as const)(
    'runs them after the run, in %s, in the expected number of turns, each once',
    async (_case, createMemoryStore, followUpTurns) => {
      const memoryStore = createMemoryStore();
      const { agent, scope, prompts, promptsReached, toolGate, start, afterFollowUps } = setup({ memoryStore });
      const run = await start();
      const runId = run.stream.runId;
      const topic = agentThreadStreamTopic(scope.resourceId, scope.threadId);
      const forward = async (contents: string) => {
        const signal = createSignal({ type: 'user', contents });
        const admitted = gate();
        await agent.getPubSub().subscribe(topic, event => {
          const data = event.data as { type?: string; signalId?: string };
          if (data?.type === 'user-message-admitted' && data.signalId === signal.id) admitted.release();
        });
        await agent.getPubSub().publish(topic, {
          type: 'signal-enqueued',
          runId,
          data: { type: 'signal-enqueued', runId, signal, sourceId: 'other-process', queued: true },
        });
        await admitted.promise;
        return signal;
      };
      const first = await forward('QUEUED_ELSEWHERE_FIRST');
      const second = await forward('QUEUED_ELSEWHERE_SECOND');
      toolGate.release();
      await run.done;
      // The run's two requests, then its follow-ups; the barrier is queued once the last follow-up started.
      await promptsReached(2 + followUpTurns);
      await afterFollowUps();

      if (memoryStore instanceof ObservedMemory) {
        expect(memoryStore.calls.filter(call => call.op === 'enqueue')).toEqual([
          { op: 'enqueue', id: first.id, toRunId: runId },
          { op: 'enqueue', id: second.id, toRunId: runId },
        ]);
      }
      const counts = (prompt: unknown) => [
        occurrences(prompt, 'QUEUED_ELSEWHERE_FIRST'),
        occurrences(prompt, 'QUEUED_ELSEWHERE_SECOND'),
      ];
      // Neither reaches the run they waited for.
      expect(prompts.slice(0, 2).map(counts)).toEqual([
        [0, 0],
        [0, 0],
      ]);
      const followUps = prompts.slice(2).filter(prompt => !textOf(prompt).includes(BARRIER));
      expect(followUps.map(counts)).toEqual(
        followUpTurns === 1
          ? [[1, 1]]
          : [
              [1, 0],
              [1, 1],
            ],
      );
      // A later turn has each once, as history.
      const barrierPrompt = prompts.find(prompt => textOf(prompt).includes(BARRIER));
      expect(counts(barrierPrompt)).toEqual([1, 1]);
    },
  );
});

describe('a parked run resumed in another process', () => {
  it('receives a signal sent after its first resolution of the memory storage failed, and is closed', async () => {
    const memoryStore = new ObservedMemory();
    // The memory storage keeps pending signals except while the test says it is unavailable.
    let unavailable = false;
    Object.defineProperty(memoryStore, 'supportsPendingSignals', { get: () => !unavailable, configurable: true });
    const parked = setup({ memoryStore, park: true });
    const suspended = gate();
    let runId: string | undefined;
    await parked.mastra.pubsub.subscribe('workflows', event => {
      if (event.type === 'workflow.suspend' && event.runId === runId) suspended.release();
    });
    const { stream } = await parked.start();
    runId = stream.runId;
    parked.toolGate.release();
    await stream.output.suspendPayload;
    await suspended.promise;

    // A second process on the same storage, with its own pubsub, resumes the run while the store can't be resolved.
    const resuming = setup({ memoryStore, storage: parked.storage });
    unavailable = true;
    const resumed = await resuming.agent.approveToolCall({ runId, toolCallId: 'call-confirm' });
    const resumedDone = (async () => {
      for await (const _ of resumed.fullStream) {
        // drain
      }
    })();
    // The resumed run's first model request asks for the tool that waits for the test.
    await resuming.toolReached.promise;
    unavailable = false;
    const sent = resuming.agent.sendSignal({ type: 'user', contents: 'AFTER_THE_RESUME' }, parked.scope);
    await expect(sent.accepted).resolves.toEqual({ action: 'deliver', runId });
    resuming.toolGate.release();
    await resumedDone;

    expect(occurrences(resuming.prompts[1], 'AFTER_THE_RESUME')).toBe(1);
    expect(memoryStore.calls).toContainEqual({ op: 'close', runId, consumedIds: [sent.signal.id] });
    expect(await memoryStore.getSignalRun({ threadId: parked.scope.threadId })).toBeNull();
  });
});

describe('a processor signal sent after its step ended', () => {
  it('cuts short a model request that has produced only reasoning, and the next request has it once', async () => {
    type SendSignal = NonNullable<Parameters<NonNullable<Processor['processInputStep']>>[0]['sendSignal']>;
    let firstStepSend: SendSignal | undefined;
    let reasoningRequestAborted = false;
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt, abortSignal }) => {
        prompts.push(prompt);
        const call = prompts.length;
        if (call === 1) {
          return {
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'call-noop', toolName: 'noop', input: '{}' },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              },
            ]),
          };
        }
        if (call === 2) {
          return {
            warnings: [],
            stream: new ReadableStream<LanguageModelV2StreamPart>({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'reasoning-start', id: 'thinking' });
                controller.enqueue({ type: 'reasoning-delta', id: 'thinking', delta: 'thinking' });
                // Ends only when the request is cut short.
                abortSignal?.addEventListener(
                  'abort',
                  () => {
                    reasoningRequestAborted = true;
                    controller.error(abortSignal.reason);
                  },
                  { once: true },
                );
                // A processor of the first step still holds its `sendSignal`, and sends while this request thinks.
                void firstStepSend!({ type: 'user', contents: 'LATE_PROCESSOR_SIGNAL' });
              },
            }),
          };
        }
        return {
          warnings: [],
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: 'answer' },
            { type: 'text-end', id: 'answer' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        };
      },
    });
    const storage = new InMemoryStore();
    const memoryStore = new ObservedMemory();
    storage.stores.memory = memoryStore;
    const agent = createEventedAgent({
      agent: new Agent({
        id: 'late-processor-signal',
        name: 'late-processor-signal',
        instructions: 'Test',
        model,
        memory: new MockMemory({ storage }),
        tools: {
          noop: createTool({
            id: 'noop',
            description: 'Does nothing',
            inputSchema: z.object({}),
            execute: async () => 'ok',
          }),
        },
        inputProcessors: [
          {
            id: 'holds-send-signal',
            async processInputStep({ stepNumber, sendSignal }) {
              if (stepNumber === 0) firstStepSend = sendSignal;
            },
          },
        ],
      }),
      pubsub: new EventEmitterPubSub(),
    });
    new Mastra({ agents: { owner: agent }, storage, logger: false });
    const scope = { resourceId: `resource-${crypto.randomUUID()}`, threadId: `thread-${crypto.randomUUID()}` };
    const stream = await agent.stream('Start', {
      memory: { thread: scope.threadId, resource: scope.resourceId },
      maxSteps: 4,
    });
    await stream.output.consumeStream();

    expect(reasoningRequestAborted).toBe(true);
    expect(prompts).toHaveLength(3);
    expect(occurrences(prompts[2], 'LATE_PROCESSOR_SIGNAL')).toBe(1);
    expect(memoryStore.calls.filter(call => call.op === 'enqueue' && call.toRunId === stream.runId)).toHaveLength(1);
  });
});

describe('evented agents whose signals stay in the process that runs them', () => {
  it.each([
    ['no memory', { withMemory: false }, 'the run has no memory, thread or resourceId'],
    [
      'memory storage without pending signals',
      { memoryStore: new NoPendingSignalsMemory() },
      "the agent's memory storage doesn't keep pending signals",
    ],
    [
      'memory storage kept per process',
      { memoryStore: new ObservedMemory() },
      "the agent's memory storage keeps pending signals in this process only",
    ],
  ] as const)('warns once when the pubsub reaches other processes (%s)', async (_case, options, reason) => {
    const { mastra, start, toolGate } = setup({ ...options, pubsub: new BrokerLikePubSub() });
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    const { done } = await start();
    toolGate.release();
    await done;

    expect(
      warn.mock.calls.filter(([message]) => String(message).includes('Signals sent to running evented agents')),
    ).toEqual([[expect.stringContaining(reason)]]);
  });

  it.each([
    ['no memory', { withMemory: false }],
    ['memory storage without pending signals', { memoryStore: new NoPendingSignalsMemory() }],
  ] as const)('delivers a signal sent during a tool from the in-process queue (%s)', async (_case, options) => {
    const { agent, mastra, scope, prompts, toolGate, start } = setup(options);
    const memoryStore = (await mastra.getStorage()!.getStore('memory'))!;
    const pendingSignals = vi.spyOn(memoryStore, 'enqueuePendingSignal');
    const { done } = await start();
    const sent = agent.sendSignal({ type: 'user', contents: 'IN_MEMORY_SEND' }, scope);
    await expect(sent.accepted).resolves.toMatchObject({ action: 'deliver' });
    toolGate.release();
    await done;

    expect(occurrences(prompts[1], 'IN_MEMORY_SEND')).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(pendingSignals).not.toHaveBeenCalled();
  });

  it('announces a cancel before cancelQueuedMessages returns, as for any agent whose signals stay in memory', async () => {
    const pubsub = new EventEmitterPubSub();
    const { agent, scope } = setup({ memoryStore: new NoPendingSignalsMemory(), pubsub });
    const publish = vi.spyOn(pubsub, 'publish');
    const cancelling = agent.cancelQueuedMessages({ ...scope, signalIds: ['never-sent'] });
    expect(publish).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        type: 'signals-cancelled',
        data: expect.objectContaining({ signalIds: ['never-sent'] }),
      }),
    );
    await expect(cancelling).resolves.toEqual({ cancelledSignalIds: [] });
  });

  it('reports once a run whose memory storage keeps no pending signals, and warns at each close it cannot make', async () => {
    const { mastra, scope } = setup({ memoryStore: new NoPendingSignalsMemory() });
    const error = vi.spyOn(mastra.getLogger(), 'error');
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    const runId = `run-${crypto.randomUUID()}`;
    const input = { agentId: 'stored-signals', signalsStored: true, state: scope };
    await closeStoredSignalRun({ mastra, runId, input, state: {} });
    await closeStoredSignalRun({ mastra, runId, input, state: {} });

    const logged = { runId, agentId: 'stored-signals', threadId: scope.threadId };
    expect(error.mock.calls).toEqual([[expect.stringContaining('cannot resolve'), logged]]);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('Could not close'))).toEqual([
      [expect.any(String), logged],
      [expect.any(String), logged],
    ]);
  });

  it('stays quiet with a pubsub inside the process', () => {
    const mastra = new Mastra({ storage: new InMemoryStore(), pubsub: new EventEmitterPubSub(), logger: false });
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    warnUnsharedAgentSignals(mastra, 'no-memory-thread');
    expect(warn).not.toHaveBeenCalled();
  });
});
