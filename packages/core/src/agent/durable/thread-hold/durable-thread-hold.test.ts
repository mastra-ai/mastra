/**
 * The two ways to hold a thread, through the methods callers use. Bus, storage and run claims are real. Two servers
 * are two runtimes on one bus and one storage; no agent runs here.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { AGENT_LEASE_TTL_MS } from '../../run-ownership';
import { createSignal } from '../../signals';
import { CallMemory } from '../../thread-hold/call-memory';
import { LeaseThreadHold } from '../../thread-hold/lease-thread-hold';
import type { AnnouncedRun, HeldThread, ThreadHold, ThreadHoldOptions } from '../../thread-hold/thread-hold';
import { AgentThreadStreamRuntime } from '../../thread-stream-runtime';
import { agentThreadStreamKey } from '../../thread-stream-topic';
import { DurableStepIds } from '../constants';
import { DefaultAgentExecutionEngine } from '../execution-engine';
import { ExecutionFence } from '../execution-fence';
import { DurableThreadHold } from './durable-thread-hold';
import type { AdmissionAnswer, SignalRunAdmissionStore } from './thread-store-lookup';

const threadId = 'thread';

const claimedRuns: ExecutionFence[] = [];
afterEach(() => {
  for (const run of claimedRuns.splice(0)) run.stopHeartbeat();
});

async function setup() {
  const storage = new InMemoryStore();
  const pubsub = new EventEmitterPubSub();
  const mastra = new Mastra({ storage, pubsub, logger: false });
  const engine = new DefaultAgentExecutionEngine('agent', mastra);
  const agent = { id: 'agent', getMastraInstance: () => mastra } as unknown as ThreadHoldOptions['agent'];
  const store = (await storage.getStore('memory')) as SignalRunAdmissionStore;
  const now = new Date();
  await store.saveThread({
    thread: { id: threadId, resourceId: 'customer', title: '', createdAt: now, updatedAt: now },
  });

  const threadOf = (resourceId: string): HeldThread => ({
    pubsub,
    key: agentThreadStreamKey(resourceId, threadId),
    threadId,
    resourceId,
  });
  /** The hold of one server. */
  const pick = (findStore: () => AdmissionAnswer, resourceId = 'customer', runtime = new AgentThreadStreamRuntime()) =>
    engine.threadHold(
      {
        runtime,
        thread: threadOf(resourceId),
        agent,
        memory: new CallMemory({ getMemory: async () => new MockMemory({ storage }) }, new RequestContext()),
      },
      findStore,
    );
  const hold = async (...args: Parameters<typeof pick>) => pick(...args);

  const claimRun = async () => {
    const workflowsStore = (await storage.getStore('workflows'))!;
    const runId = `run-${randomUUID()}`;
    const run = await ExecutionFence.claim({
      runId,
      agentId: 'agent',
      mode: 'acquire',
      workflowsStore,
      leaseProvider: pubsub,
    });
    claimedRuns.push(run);
    await run.coverMemory(store);
    return run;
  };

  return { pick, hold, storage, store, pubsub, claimRun, thread: threadOf('customer') };
}

/** Puts `run` on the thread as a start does. Resolves how it leaves again. */
async function enterStoredThread(hold: ThreadHold, run: ExecutionFence, abortSignal?: AbortSignal) {
  const entry = await hold.entryFor({ executionFence: run, recoverHolder: async () => true, abortSignal }, 'start');
  await entry!.enter();
  return () => entry!.leave();
}

describe('how a durable agent holds a thread', () => {
  it('is picked at once when the store is known, and is always the lease without a resource', async () => {
    const { pick, store } = await setup();

    expect(pick(() => store)).toBeInstanceOf(DurableThreadHold);
    expect(pick(() => undefined)).toBeInstanceOf(LeaseThreadHold);

    const findStore = vi.fn(() => store);
    expect(pick(findStore, '')).toBeInstanceOf(LeaseThreadHold);
    expect(findStore).not.toHaveBeenCalled();
  });

  it('is picked once storage has answered, and not at all when storage fails', async () => {
    const { pick, store } = await setup();

    expect(await pick(async () => store)).toBeInstanceOf(DurableThreadHold);
    expect(await pick(async () => undefined)).toBeInstanceOf(LeaseThreadHold);

    const failing = async () => {
      throw new Error('storage unavailable');
    };
    await expect(pick(failing)).rejects.toThrow('storage unavailable');
  });
});

describe.each(['the lease', 'storage'] as const)('a thread held through %s', kind => {
  it('shows another server the run on it until that run leaves, and ends its wait then', async () => {
    const { hold, store, claimRun, thread } = await setup();
    const usesStorage = kind === 'storage';
    const findStore = () => (usesStorage ? store : undefined);
    const runtime = new AgentThreadStreamRuntime();
    const here = await hold(findStore, 'customer', runtime);
    const elsewhere = await hold(findStore);
    const run = await claimRun();
    const { runId } = run;
    const announced = (id: string): AnnouncedRun => ({ runId: id, hasClaim: usesStorage, storesSignals: usesStorage });
    expect(await elsewhere.activeRun()).toBeUndefined();

    let leave: () => unknown;
    if (usesStorage) {
      leave = await enterStoredThread(here, run);
    } else {
      expect(await here.reserve(runId)).toMatchObject({ acquired: true });
      leave = () => {
        here.giveBack(runId);
        return runtime.announceUnstartedRun(thread, runId);
      };
    }

    expect(await elsewhere.activeRun()).toBe(runId);
    expect(await elsewhere.holdsThread(announced(runId))).toBe(true);
    expect(await elsewhere.holdsThread(announced('an-ended-run'))).toBe(false);

    const wait = elsewhere.waitForRun(runId);
    await leave();
    expect(await wait).toBe('ended');
    expect(await elsewhere.activeRun()).toBeUndefined();
  });
});

describe('a start on a thread that another server holds', () => {
  it('is refused by the lease, which names the holder, until the holder gives it back', async () => {
    const { hold } = await setup();
    const here = await hold(() => undefined);
    const elsewhere = await hold(() => undefined);
    await elsewhere.reserve('holder');

    const refused = await here.reserve('run');
    expect(refused.acquired).toBe(false);
    expect(await here.activeRun()).toBe('holder');

    elsewhere.giveBack('holder');
    await vi.waitFor(async () => expect(await here.reserve('run')).toMatchObject({ acquired: true }));
  });

  it('waits when storage holds the thread, and takes no lease', async () => {
    const { hold, store, pubsub, claimRun } = await setup();
    const lease = vi.spyOn(pubsub, 'acquireLease');
    const here = await hold(() => store);
    const elsewhere = await hold(() => store);
    const [holder, run] = await Promise.all([claimRun(), claimRun()]);
    const leave = await enterStoredThread(elsewhere, holder);
    // Resolves once the store refused the thread to `run`.
    const admit = vi.spyOn(store, 'tryAdmitSignalRun');

    const entering = enterStoredThread(here, run);
    await vi.waitFor(() => expect(admit).toHaveBeenCalled());
    expect(await admit.mock.results[0]!.value).toEqual({ acquired: false, holder: holder.runId });
    expect(await store.getSignalRun({ threadId })).toBe(holder.runId);

    await leave();
    await entering;
    expect(await store.getSignalRun({ threadId })).toBe(run.runId);
    expect(lease).not.toHaveBeenCalled();
  });

  it('leaves nothing behind when its caller aborts while the holder still runs', async () => {
    vi.useFakeTimers();
    try {
      const { hold, store, pubsub, claimRun } = await setup();
      const runtime = new AgentThreadStreamRuntime();
      const here = await hold(() => store, 'customer', runtime);
      const [holder, run] = [await claimRun(), await claimRun()];
      await enterStoredThread(await hold(() => store), holder);
      const subscribe = vi.spyOn(pubsub, 'subscribe');
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      const awaiting = vi.spyOn(runtime, 'whileAwaiting');
      const reads = [vi.spyOn(store, 'getSignalRun'), vi.spyOn(runtime, 'readRunClaimInTime')];

      const caller = new AbortController();
      const entering = enterStoredThread(here, run, caller.signal);
      const refused = expect(entering).rejects.toThrow('the caller left');
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_TTL_MS);
      const readsWhileWaiting = reads.map(read => read.mock.calls.length);
      expect(Math.min(...readsWhileWaiting)).toBeGreaterThan(0);
      let forgotten = false;
      void awaiting.mock.results[0]!.value.then(() => (forgotten = true));

      caller.abort(new Error('the caller left'));
      await refused;
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_TTL_MS * 5);

      const [topic, listener] = subscribe.mock.calls[0]!;
      expect(unsubscribe).toHaveBeenCalledWith(topic, listener);
      // Settles once the run is no longer listed as waiting for the holder.
      expect(forgotten).toBe(true);
      expect(reads.map(read => read.mock.calls.length)).toEqual(readsWhileWaiting);
      expect(await store.getSignalRun({ threadId })).toBe(holder.runId);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A broker can lose events, or leave a subscribe pending until it is back. The database still knows who has the thread.
describe('a wait for a run on another server, when the broker or the database does not answer', () => {
  const never = () => new Promise<never>(() => {});

  /** A run on the thread, and what waits for it on another server. */
  async function heldThread() {
    vi.useFakeTimers();
    const context = await setup();
    const { hold, store, claimRun, storage } = context;
    const [here, elsewhere] = [await hold(() => store), await hold(() => store)];
    const [holder, run] = [await claimRun(), await claimRun()];
    const leave = await enterStoredThread(elsewhere, holder);

    const { runId, runFence } = holder;
    const workflows = (await storage.getStore('workflows'))!;
    const releaseClaim = () => {
      holder.stopHeartbeat();
      return workflows.releaseRunOwnership(runFence!);
    };
    /** The thread still names a parked run, but its claim is free. */
    const park = async () => {
      const snapshot = { runId, status: 'suspended', value: {}, context: {}, timestamp: Date.now() } as never;
      await workflows.persistWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId, snapshot });
      await releaseClaim();
    };

    let ended = false;
    const track = (wait: Promise<unknown>) => void wait.then(() => (ended = true));
    return {
      ...context,
      run,
      leave,
      park,
      releaseClaim,
      hasEnded: () => ended,
      waits: {
        'a turn': () => track(enterStoredThread(here, run)),
        'a session': () => track(here.waitForRun(runId)),
      },
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['a turn', 'a session'] as const)(
    'ends for %s while subscribing hangs, and closes the subscription once it opens',
    async waiting => {
      const held = await heldThread();
      let open!: () => void;
      const opening = new Promise<void>(resolve => (open = resolve));
      vi.spyOn(held.pubsub, 'subscribe').mockReturnValue(opening);
      const unsubscribe = vi.spyOn(held.pubsub, 'unsubscribe');
      held.waits[waiting]();
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_TTL_MS * 3);
      expect(held.hasEnded()).toBe(false);

      await held.leave();
      await held.releaseClaim();
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_TTL_MS);
      expect(held.hasEnded()).toBe(true);
      expect(unsubscribe).not.toHaveBeenCalled();

      open();
      await vi.advanceTimersByTimeAsync(0);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    },
  );

  it('ends although unsubscribing hangs', async () => {
    const held = await heldThread();
    vi.spyOn(held.pubsub, 'unsubscribe').mockImplementation(never);
    held.waits['a turn']();
    await vi.advanceTimersByTimeAsync(0);

    await held.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.hasEnded()).toBe(true);
  });

  it('looks again after a read of the thread that never answers', async () => {
    const held = await heldThread();
    vi.spyOn(held.pubsub, 'subscribe').mockResolvedValue();
    const read = vi.spyOn(held.store, 'getSignalRun').mockImplementationOnce(never);
    held.waits['a turn']();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);

    await held.leave();
    await vi.advanceTimersByTimeAsync(AGENT_LEASE_TTL_MS);
    expect(held.hasEnded()).toBe(true);
  });

  it.each(['end', 'park'] as const)('notices a missed %s of the run within one lease TTL', async how => {
    const held = await heldThread();
    vi.spyOn(held.pubsub, 'subscribe').mockResolvedValue();
    held.waits['a turn']();
    await vi.advanceTimersByTimeAsync(0);

    if (how === 'end') await held.leave();
    else await held.park();
    await vi.advanceTimersByTimeAsync(AGENT_LEASE_TTL_MS);
    expect(held.hasEnded()).toBe(true);
    expect(await held.store.getSignalRun({ threadId })).toBe(held.run.runId);
  });

  it('sees at once that the run ended before the subscription was open', async () => {
    const held = await heldThread();
    vi.spyOn(held.pubsub, 'subscribe').mockImplementation(async () => {
      await held.leave();
    });

    held.waits['a turn']();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.hasEnded()).toBe(true);
  });
});

describe('a message for the run on a thread', () => {
  const signal = createSignal({ type: 'user', contents: 'also add a note' });

  it('is not answered by a lease', async () => {
    const { hold } = await setup();
    const held = await hold(() => undefined);

    expect(held.sendToHolder({ signal, queued: false, ifActive: 'deliver' })).toBeUndefined();
  });

  it('gets the answer its sender asked for, and none on a free thread', async () => {
    const { hold, store, claimRun } = await setup();
    const elsewhere = await hold(() => store);
    const send = (options: { ifActive?: 'deliver' | 'persist' | 'discard'; onlyRunId?: string; scopes?: string[] }) =>
      elsewhere.sendToHolder({ signal, queued: false, ifActive: 'deliver', ...options });
    expect(await send({ ifActive: 'persist' })).toBeUndefined();

    const run = await claimRun();
    await enterStoredThread(await hold(() => store), run);
    const holderRunId = run.runId;

    const saved = { holderRunId, accepted: { action: 'persist' } };
    expect(await send({ ifActive: 'persist' })).toEqual(saved);
    expect(await send({ ifActive: 'persist', onlyRunId: holderRunId })).toEqual(saved);

    const dropped = { holderRunId, accepted: { action: 'discard' } };
    expect(await send({ ifActive: 'discard' })).toEqual(dropped);
    expect(await send({ onlyRunId: 'an-ended-run' })).toEqual(dropped);

    const blocked = { action: 'blocked', reason: 'scope-mismatch', runId: holderRunId };
    expect(await send({ scopes: ['billing'] })).toEqual({ holderRunId, accepted: blocked });
  });
});

describe('CallMemory', () => {
  it('calls a memory function once per call, and again after a failure', async () => {
    const memory = new MockMemory();
    const getMemory = vi.fn(async () => memory);
    getMemory.mockRejectedValueOnce(new Error('tenant database unavailable'));
    const callMemory = new CallMemory({ getMemory } as never, new RequestContext());

    await expect(Promise.all([callMemory.load(), callMemory.load()])).rejects.toThrow('tenant database unavailable');
    expect(getMemory).toHaveBeenCalledTimes(1);

    expect(await Promise.all([callMemory.load(), callMemory.load()])).toEqual([memory, memory]);
    expect(getMemory).toHaveBeenCalledTimes(2);
  });
});
