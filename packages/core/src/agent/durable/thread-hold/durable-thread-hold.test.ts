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
import { createSignal } from '../../signals';
import { CallMemory } from '../../thread-hold/call-memory';
import { LeaseThreadHold } from '../../thread-hold/lease-thread-hold';
import type { AnnouncedRun, HeldThread, ThreadHold, ThreadHoldOptions } from '../../thread-hold/thread-hold';
import { AgentThreadStreamRuntime } from '../../thread-stream-runtime';
import { agentThreadStreamKey } from '../../thread-stream-topic';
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
  const hold = (
    findStore: () => AdmissionAnswer,
    resourceId = 'customer',
    runtime = new AgentThreadStreamRuntime(),
    callsMemoryFunction = false,
  ) =>
    engine.threadHold(
      {
        runtime,
        thread: threadOf(resourceId),
        agent,
        memory: new CallMemory({ getMemory: async () => new MockMemory({ storage }) }, new RequestContext()),
      },
      { find: findStore, callsMemoryFunction },
    );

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

  return { hold, store, pubsub, claimRun, thread: threadOf('customer') };
}

/** Puts `run` on the thread as a start does. Resolves how it leaves again. */
async function enterStoredThread(hold: ThreadHold, run: ExecutionFence) {
  const entry = await hold.entryFor({ executionFence: run, recoverHolder: async () => true }, 'start');
  await entry!.enter();
  return () => entry!.leave();
}

describe('how a durable agent holds a thread', () => {
  it('is known at once when the store is, and always the lease without a resource', async () => {
    const { hold, store } = await setup();

    expect(hold(() => store).usesLease).toBe(false);
    expect(hold(() => undefined)).toBeInstanceOf(LeaseThreadHold);

    const findStore = vi.fn(() => store);
    const engineHold = hold(findStore, '');
    expect(engineHold.usesLease).toBe(true);
    expect(findStore).not.toHaveBeenCalled();
  });

  it('can only be asked once storage has answered', async () => {
    const { hold, store } = await setup();
    const held = hold(async () => store);

    expect(held).toBeInstanceOf(DurableThreadHold);
    expect(() => held.usesLease).toThrow('Await `hold.settle()` first');

    await held.settle();
    expect(held.settle()).toBeUndefined();
    expect(held.usesLease).toBe(false);
  });

  it('calls a memory function only once a caller needs the answer', async () => {
    const { hold, store } = await setup();
    const findStore = vi.fn(async () => store);
    const held = hold(findStore, 'customer', undefined, true);
    expect(findStore).not.toHaveBeenCalled();

    expect(await held.activeRun()).toBeUndefined();
    expect(held.usesLease).toBe(false);
    expect(findStore).toHaveBeenCalledTimes(1);
  });

  it('is the lease after a failure, until storage answers', async () => {
    const { hold, store } = await setup();
    const findStore = vi.fn<() => Promise<SignalRunAdmissionStore>>(async () => store);
    findStore.mockRejectedValueOnce(new Error('storage unavailable'));
    const held = hold(findStore);

    await held.settle();
    expect(held.usesLease).toBe(true);

    expect(await held.reserve('run')).toEqual({ acquired: true, owner: 'run' });
    expect(held.usesLease).toBe(false);
    expect(findStore).toHaveBeenCalledTimes(2);
  });
});

describe.each(['the lease', 'storage'] as const)('a thread held through %s', kind => {
  it('shows another server the run on it until that run leaves, and ends its wait then', async () => {
    const { hold, store, claimRun, thread } = await setup();
    const usesStorage = kind === 'storage';
    const findStore = () => (usesStorage ? store : undefined);
    const runtime = new AgentThreadStreamRuntime();
    const here = hold(findStore, 'customer', runtime);
    const elsewhere = hold(findStore);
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
    const here = hold(() => undefined);
    const elsewhere = hold(() => undefined);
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
    const here = hold(() => store);
    const elsewhere = hold(() => store);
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
});

describe('a stop while storage cannot be found', () => {
  it('reaches the run on the lease, and fails when the lease names none', async () => {
    const { hold } = await setup();
    const held = hold(async () => {
      throw new Error('storage unavailable');
    });
    await expect(held.runToStop()).rejects.toThrow('storage unavailable');

    await hold(() => undefined).reserve('run');
    expect(await held.runToStop()).toBe('run');
  });
});

describe('a message for the run on a thread', () => {
  const signal = createSignal({ type: 'user', contents: 'also add a note' });

  it('is not answered by a lease', async () => {
    const { hold } = await setup();
    const held = hold(() => undefined);

    expect(held.sendToHolder({ signal, queued: false, ifActive: 'deliver' })).toBeUndefined();
  });

  it('gets the answer its sender asked for, and none on a free thread', async () => {
    const { hold, store, claimRun } = await setup();
    const elsewhere = hold(() => store);
    const send = (options: { ifActive?: 'deliver' | 'persist' | 'discard'; onlyRunId?: string; scopes?: string[] }) =>
      elsewhere.sendToHolder({ signal, queued: false, ifActive: 'deliver', ...options });
    expect(await send({ ifActive: 'persist' })).toBeUndefined();

    const run = await claimRun();
    await enterStoredThread(
      hold(() => store),
      run,
    );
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
