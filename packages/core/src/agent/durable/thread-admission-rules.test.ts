/**
 * The execution engine's thread admission rules (COR-1713), asked of a real engine on a real Mastra with an
 * InMemoryStore: real run claims, memory fences, loop snapshots and signal rows. The caller's two callbacks, the wait for
 * a holder and the recovery of a crashed one, are the test's. Nothing here needs an agent to call the rules.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import type { RunFence } from '../../storage/run-fencing';
import { RUN_FENCE_CONFLICT_ERROR_ID } from '../../storage/run-fencing';
import type { WorkflowRunState } from '../../workflows/types';
import { createSignal } from '../signals';
import { AgentThreadLeaseConflictError } from '../thread-stream-runtime';
import { DurableStepIds } from './constants';
import { DefaultAgentExecutionEngine } from './execution-engine';
import type { ThreadAdmissionRun } from './execution-engine';
import { EXECUTION_ABANDONED_ERROR_ID, ExecutionFence } from './execution-fence';
import { CONSUMED_SIGNAL_IDS_KEY } from './stored-signal-drain';
import type { SignalRunAdmissionStore, StoredStartInput } from './thread-admission';

/** Storage whose memory store admits signal runs, as a shared database's adapter does. */
function admittingStorage() {
  const storage = new InMemoryStore();
  // Derived from an in-memory store, but not one: an in-memory store never admits as a shared one, whatever it says.
  const memory: InMemoryMemory = Object.create(new InMemoryMemory({ db: new InMemoryDB() }));
  Object.defineProperty(memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  memory.tryAdmitSignalRun = async () => {
    throw new Error('admission itself is not exercised here');
  };
  storage.stores.memory = memory;
  return { storage, memory };
}

/** An in-process bus that says it reaches other processes, as a broker does. */
class BrokerBus extends EventEmitterPubSub {
  override get deliversAcrossProcesses() {
    return true;
  }
}

function engineOn(storage: InMemoryStore, pubsub?: EventEmitterPubSub) {
  const mastra = new Mastra({ storage, logger: false, ...(pubsub ? { pubsub } : {}) });
  return { engine: new DefaultAgentExecutionEngine('agent', mastra), mastra };
}

const localBuses = () => [new EventEmitterPubSub()];

// The thread runtime, preparation, abort and settlement all read this answer: one that outlived a storage swap would
// have some of them take the thread lease while others admit the same agent's runs.
describe('threadAdmissionStore', () => {
  it('answers again after the memory or Mastra storage is swapped', async () => {
    const admitting = admittingStorage();
    const memory = new MockMemory({ storage: admitting.storage });
    const { engine, mastra } = engineOn(new InMemoryStore());
    const ask = () => engine.threadAdmissionStore(memory, async () => memory, localBuses);

    expect(await ask()).toBe(admitting.memory);
    // Settled: answered without yielding, which keeps the lease timing of agents that aren't admitted.
    expect(ask()).toBe(admitting.memory);

    memory.setStorage(new InMemoryStore());
    expect(await ask()).toBeUndefined();

    memory.setStorage(admitting.storage);
    expect(await ask()).toBe(admitting.memory);

    const unfenced = new InMemoryStore();
    unfenced.stores.workflows!.supportsRunFencing = () => false;
    mastra.setStorage(unfenced);
    expect(await ask()).toBeUndefined();
  });

  // The in-memory store admits only within this process: its pointers, claims and fences are nobody else's. A run a
  // broker bus carries to another process, or a memory kept apart from Mastra's workflows, is outside what it sees.
  it('admits through the in-memory store only when memory and workflows share it and every bus stays in the process', async () => {
    const storage = new InMemoryStore();
    const memoryStore = await storage.getStore('memory');
    const memory = new MockMemory({ storage });
    const local = engineOn(storage).engine;
    let agentBus: EventEmitterPubSub = new EventEmitterPubSub();
    const ask = (engine: DefaultAgentExecutionEngine, mem = memory) =>
      engine.threadAdmissionStore(
        mem,
        async () => mem,
        () => [agentBus],
      );
    expect(await ask(local)).toBe(memoryStore);

    // Memory on a store of its own, apart from the store that holds the run claims.
    const apart = engineOn(new InMemoryStore()).engine;
    expect(await ask(apart, new MockMemory({ storage: new InMemoryStore() }))).toBeUndefined();

    // Mastra's bus reaches other processes.
    const brokered = new InMemoryStore();
    const broker = engineOn(brokered, new BrokerBus()).engine;
    expect(await ask(broker, new MockMemory({ storage: brokered }))).toBeUndefined();

    // The agent's own bus changes after registration: read at every call, never kept.
    agentBus = new BrokerBus();
    expect(ask(local)).toBeUndefined();
    agentBus = new EventEmitterPubSub();
    expect(ask(local)).toBe(memoryStore);
  });

  it('keeps the thread lease for an in-memory store that declares its signals shared across processes', async () => {
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    Object.defineProperty(memoryStore, 'pendingSignalsSharedAcrossProcesses', { value: true });
    const memory = new MockMemory({ storage });
    const { engine } = engineOn(storage);
    expect(await engine.threadAdmissionStore(memory, async () => memory, localBuses)).toBeUndefined();
  });

  it('keeps no failed answer', async () => {
    const admitting = admittingStorage();
    const memory = new MockMemory({ storage: admitting.storage });
    const { engine } = engineOn(new InMemoryStore());
    vi.spyOn(admitting.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(engine.threadAdmissionStore(memory, async () => memory, localBuses)).rejects.toThrow(
      'storage unavailable',
    );
    expect(await engine.threadAdmissionStore(memory, async () => memory, localBuses)).toBe(admitting.memory);
  });

  // A reader that only uses a settled answer starts a lookup it never awaits.
  it('a failed lookup nobody awaits is no unhandled rejection, and a waiting caller of the same lookup still gets it', async () => {
    const admitting = admittingStorage();
    const memory = new MockMemory({ storage: admitting.storage });
    const { engine } = engineOn(new InMemoryStore());
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.spyOn(admitting.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));
      const unawaited = engine.threadAdmissionStore(memory, async () => memory, localBuses);
      expect(unawaited).toBeInstanceOf(Promise);
      // The same lookup, still in flight.
      await expect(engine.threadAdmissionStore(memory, async () => memory, localBuses)).rejects.toThrow(
        'storage unavailable',
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

const fences: ExecutionFence[] = [];
afterEach(() => {
  for (const fence of fences.splice(0)) fence.stopHeartbeat();
});

const conflict = { id: RUN_FENCE_CONFLICT_ERROR_ID };

/**
 * One Mastra on an InMemoryStore whose memory admits runs, a thread on it, and the engine of agent `support`. Holders
 * are runs of `support` or of another agent, with real claims, memory fences, loop snapshots and signal rows.
 */
async function world(recovery: 'auto' | 'off' = 'off') {
  const storage = new InMemoryStore();
  const pubsub = new EventEmitterPubSub();
  const mastra = new Mastra({ storage, pubsub, logger: false, recovery: { durableAgents: recovery } });
  const engine = new DefaultAgentExecutionEngine('support', mastra);
  const workflows = (await storage.getStore('workflows'))!;
  const memoryStore = (await storage.getStore('memory'))! as SignalRunAdmissionStore;
  const memory = new MockMemory({ storage });
  const thread = { threadId: `thread-${randomUUID()}`, resourceId: 'customer' };
  const date = new Date(Date.now() - 60_000);
  await memoryStore.saveThread({
    thread: { id: thread.threadId, resourceId: thread.resourceId, title: '', createdAt: date, updatedAt: date },
  });

  /** A real claim of a new run (or `runId`), its memory fence raised as a run claim does it. */
  async function claim(runId = `run-${randomUUID()}`, agentId = 'support') {
    const fence = await ExecutionFence.claim({
      workflowsStore: workflows,
      leaseProvider: pubsub,
      agentId,
      runId,
      mode: 'acquire',
    });
    fences.push(fence);
    await fence.coverMemory(memoryStore);
    return fence;
  }
  const runFence = (fence: ExecutionFence): RunFence => ({
    runId: fence.runId,
    generation: fence.generation!,
    ownerId: fence.executionId,
  });

  /** A run that became the thread's signal run, took `signals` sent to it, and stays live. */
  async function holder({ agentId = 'support', signals = 0 } = {}) {
    const fence = await claim(undefined, agentId);
    expect(await memoryStore.tryAdmitSignalRun({ ...thread, fence: runFence(fence) })).toEqual({ acquired: true });
    const sent = [];
    for (let index = 0; index < signals; index++) sent.push(await send(fence.runId));
    if (signals)
      await memoryStore.claimPendingSignals({ ...thread, runId: fence.runId, consumedIds: [], fence: runFence(fence) });
    return { fence, runId: fence.runId, agentId, sent: sent.map(message => message.id) };
  }

  /** Stops the holder's process: its claim no longer renews and is no longer live. */
  async function stop(fence: ExecutionFence) {
    fence.stopHeartbeat();
    expect(await workflows.releaseRunOwnership(runFence(fence))).toBe(true);
  }

  /** Saves the holder's loop snapshot with `status`, the signals it committed as consumed, as its steps do. */
  async function saveLoop(
    run: { runId: string; agentId: string },
    status: WorkflowRunState['status'],
    consumed: string[] = [],
  ) {
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: run.runId,
      snapshot: {
        runId: run.runId,
        status,
        value: {},
        context: {
          input: { agentId: run.agentId, runId: run.runId, signalsStored: true, state: { ...thread } },
          __state: { [CONSUMED_SIGNAL_IDS_KEY]: consumed },
        },
        activePaths: [],
        activeStepsPath: {},
        suspendedPaths: {},
        resumeLabels: {},
        serializedStepGraph: [],
        timestamp: Date.now(),
      } as unknown as WorkflowRunState,
    });
  }

  async function send(toRunId: string) {
    const message = createSignal({ type: 'user', contents: 'a signal' }).toDBMessage(thread);
    expect(await memoryStore.enqueuePendingSignal({ message, toRunId })).toBe('accepted');
    return message;
  }

  const signalRun = () => memoryStore.getSignalRun({ threadId: thread.threadId });
  /** What the run's first model request would claim. */
  const claimed = async (fence: ExecutionFence) =>
    (
      await memoryStore.claimPendingSignals({ ...thread, runId: fence.runId, consumedIds: [], fence: runFence(fence) })
    ).map(message => message.id);
  /** Gives the thread back, as the holder's end does. */
  const close = (fence: ExecutionFence) =>
    memoryStore.closeSignalRun({ ...thread, runId: fence.runId, consumedIds: [], fence: runFence(fence) });

  const waits: { runId: string; live: boolean }[] = [];
  const recoveries: { runId: string; agentId: string }[] = [];
  /** The run a contender with `fence` passes to its admission; the two callbacks are the caller's. */
  function contender(
    fence: ExecutionFence,
    {
      waitForHolder = async () => {
        throw new Error('waited for a holder it should not wait for');
      },
      recoverHolder = async () => true,
      ...rest
    }: {
      waitForHolder?: (runId: string, live: boolean) => Promise<unknown>;
      recoverHolder?: (runId: string, agentId: string) => Promise<boolean>;
      abortSignal?: AbortSignal;
      storedInput?: StoredStartInput;
    } = {},
  ): ThreadAdmissionRun {
    return {
      executionFence: fence,
      admissionStore: () =>
        engine.threadAdmissionStore(
          memory,
          async () => memory,
          () => [],
        ),
      waitForHolder: async (_thread, runId, live) => {
        waits.push({ runId, live });
        return waitForHolder(runId, live);
      },
      recoverHolder: async (runId, agentId) => {
        recoveries.push({ runId, agentId });
        return recoverHolder(runId, agentId);
      },
      ...rest,
    };
  }
  async function admit(run: ThreadAdmissionRun, mode: 'start' | 'resume' = 'start') {
    const admitter = await engine.threadAdmission(run, mode);
    expect(admitter).toBeDefined();
    return admitter!(thread);
  }

  return {
    mastra,
    engine,
    workflows,
    memoryStore,
    thread,
    claim,
    runFence,
    holder,
    stop,
    saveLoop,
    send,
    signalRun,
    claimed,
    close,
    contender,
    admit,
    waits,
    recoveries,
  };
}

describe('a run that wants its thread', () => {
  it('takes a free thread at once, also when its caller already aborted', async () => {
    const w = await world();
    const run = await w.claim();
    const aborted = new AbortController();
    aborted.abort(new Error('caller gone'));
    await w.admit(w.contender(run, { abortSignal: aborted.signal }));
    expect(await w.signalRun()).toBe(run.runId);
    expect(w.waits).toEqual([]);
  });

  it('waits for a live holder, then takes the thread once the holder gave it back', async () => {
    const w = await world();
    const holder = await w.holder();
    const run = await w.claim();
    await w.admit(
      w.contender(run, {
        waitForHolder: async () => {
          // Still the holder's while the contender waits.
          expect(await w.signalRun()).toBe(holder.runId);
          await w.close(holder.fence);
        },
      }),
    );
    expect(w.waits).toEqual([{ runId: holder.runId, live: true }]);
    expect(await w.signalRun()).toBe(run.runId);
  });

  it('of two runs that want a free thread at once, one takes it and the other waits for it', async () => {
    const w = await world();
    const [a, b] = await Promise.all([w.claim(), w.claim()]);
    let first: string | null = null;
    const waitThenFree = async (holderId: string) => {
      first = holderId;
      await w.close(holderId === a.runId ? a : b);
    };
    await Promise.all([
      w.admit(w.contender(a, { waitForHolder: waitThenFree })),
      w.admit(w.contender(b, { waitForHolder: waitThenFree })),
    ]);
    expect(w.waits).toHaveLength(1);
    expect(first).not.toBeNull();
    // The one that waited holds the thread now.
    expect(await w.signalRun()).toBe(first === a.runId ? b.runId : a.runId);
  });

  // A parked approval of another agent, or of its own, never ends by itself: waiting for it would wait forever.
  it.each(['support', 'billing'])(
    "takes the thread over from a run of agent %s parked on an approval; the parked run's late write is refused",
    async agentId => {
      const w = await world();
      const holder = await w.holder({ agentId, signals: 2 });
      const [consumed, unconsumed] = holder.sent;
      await w.saveLoop(holder, 'suspended', [consumed!]);
      await w.stop(holder.fence);

      const run = await w.claim();
      await w.admit(w.contender(run));

      expect(await w.signalRun()).toBe(run.runId);
      expect(w.waits).toEqual([]);
      // What the parked run took and did not consume reaches the new run; what it consumed does not.
      expect(await w.claimed(run)).toEqual([unconsumed]);
      await expect(
        w.memoryStore.claimPendingSignals({
          ...w.thread,
          runId: holder.runId,
          consumedIds: [],
          fence: w.runFence(holder.fence),
        }),
      ).rejects.toMatchObject(conflict);
    },
  );

  // A run whose end was saved but whose close never ran (its terminal delivery was abandoned) keeps the thread.
  it('settles a run that ended without giving the thread back, from the consumed set it committed', async () => {
    const w = await world();
    const holder = await w.holder({ signals: 2 });
    const [consumed, unconsumed] = holder.sent;
    await w.saveLoop(holder, 'success', [consumed!]);
    await w.stop(holder.fence);

    const run = await w.claim();
    await w.admit(w.contender(run));

    expect(await w.signalRun()).toBe(run.runId);
    expect(await w.claimed(run)).toEqual([unconsumed]);
  });

  it('takes the thread over from a crashed run when recovery is off, without recovering it', async () => {
    const w = await world('off');
    const holder = await w.holder({ agentId: 'billing', signals: 1 });
    await w.saveLoop(holder, 'running');
    await w.stop(holder.fence);

    const run = await w.claim();
    await w.admit(w.contender(run));

    expect(w.recoveries).toEqual([]);
    expect(await w.signalRun()).toBe(run.runId);
    // Nothing was committed as consumed: the crashed run's signal goes to the new run.
    expect(await w.claimed(run)).toEqual(holder.sent);
  });

  // A crash between the admission and the first checkpoint leaves nothing to recover, whatever the recovery setting.
  it.each(['off', 'auto'] as const)(
    "with recovery '%s', takes the thread over from a run that crashed before its first checkpoint",
    async recovery => {
      const w = await world(recovery);
      const holder = await w.holder({ agentId: 'billing', signals: 1 });
      await w.stop(holder.fence);

      const run = await w.claim();
      await w.admit(w.contender(run));

      expect(w.recoveries).toEqual([]);
      expect(w.waits).toEqual([]);
      expect(await w.signalRun()).toBe(run.runId);
      expect(await w.claimed(run)).toEqual(holder.sent);
    },
  );

  // With 'auto' the crashed run is continued by its own agent, as the next boot would; the new run waits for it.
  it("with recovery 'auto', recovers a crashed run through its own agent, then waits for it", async () => {
    const w = await world('auto');
    const holder = await w.holder({ agentId: 'billing' });
    await w.saveLoop(holder, 'running');
    await w.stop(holder.fence);

    const run = await w.claim();
    await w.admit(
      w.contender(run, {
        recoverHolder: async () => {
          // The recovery takes the run's claim and finishes it, which gives the thread back.
          const recovered = await ExecutionFence.claim({
            workflowsStore: w.workflows,
            leaseProvider: w.mastra.pubsub,
            agentId: 'billing',
            runId: holder.runId,
            mode: 'recover',
          });
          fences.push(recovered);
          await recovered.coverMemory(w.memoryStore);
          await w.close(recovered);
          return true;
        },
        // The recovered run already gave the thread back.
        waitForHolder: async () => {},
      }),
    );

    expect(w.recoveries).toEqual([{ runId: holder.runId, agentId: 'billing' }]);
    expect(w.waits).toEqual([{ runId: holder.runId, live: false }]);
    expect(await w.signalRun()).toBe(run.runId);
  });

  it("with recovery 'auto', takes the thread over from a crashed run this process can't recover", async () => {
    const w = await world('auto');
    const holder = await w.holder({ agentId: 'billing', signals: 1 });
    await w.saveLoop(holder, 'running');
    await w.stop(holder.fence);

    const run = await w.claim();
    await w.admit(w.contender(run, { recoverHolder: async () => false }));

    expect(w.recoveries).toEqual([{ runId: holder.runId, agentId: 'billing' }]);
    expect(w.waits).toEqual([]);
    expect(await w.signalRun()).toBe(run.runId);
    expect(await w.claimed(run)).toEqual(holder.sent);
  });

  // The holder's process was only slow: it claimed its run again between the contender's read and its takeover.
  it('leaves a holder alone that came back to life before the takeover, and waits for it', async () => {
    const w = await world('off');
    const holder = await w.holder();
    await w.saveLoop(holder, 'running');
    await w.stop(holder.fence);

    const run = await w.claim();
    let revived: ExecutionFence | undefined;
    const claimRunOwnership = w.workflows.claimRunOwnership.bind(w.workflows);
    vi.spyOn(w.workflows, 'claimRunOwnership').mockImplementation(async args => {
      if (args.runId === holder.runId && args.ownerId === run.executionId && !revived) {
        revived = await ExecutionFence.claim({
          workflowsStore: w.workflows,
          leaseProvider: w.mastra.pubsub,
          agentId: 'support',
          runId: holder.runId,
          mode: 'recover',
        });
        fences.push(revived);
        await revived.coverMemory(w.memoryStore);
      }
      return claimRunOwnership(args);
    });

    await w.admit(
      w.contender(run, {
        waitForHolder: async () => {
          // Not taken over: still the thread's run, and its writes still go through.
          expect(await w.signalRun()).toBe(holder.runId);
          expect(await w.claimed(revived!)).toEqual([]);
          await w.close(revived!);
        },
      }),
    );
    expect(w.waits).toEqual([{ runId: holder.runId, live: false }]);
    expect(await w.signalRun()).toBe(run.runId);
  });

  it.each(['before it asks', 'while it reads the holder'] as const)(
    'a run aborted %s displaces nobody: a parked holder keeps the thread',
    async when => {
      const w = await world();
      const holder = await w.holder({ agentId: 'billing' });
      await w.saveLoop(holder, 'suspended');
      await w.stop(holder.fence);

      const run = await w.claim();
      const aborted = new AbortController();
      if (when === 'before it asks') aborted.abort(new Error('caller gone'));
      else {
        // The only read of a parked holder before the takeover: its snapshot is read once its run is claimed.
        const load = w.workflows.loadWorkflowRunStatus.bind(w.workflows);
        vi.spyOn(w.workflows, 'loadWorkflowRunStatus').mockImplementation(async args => {
          aborted.abort(new Error('caller gone'));
          return load(args);
        });
      }
      await expect(w.admit(w.contender(run, { abortSignal: aborted.signal }))).rejects.toThrow('caller gone');

      expect(await w.signalRun()).toBe(holder.runId);
      expect(w.waits).toEqual([]);
      // Not fenced off: the parked run's own writes still go through.
      expect(await w.claimed(holder.fence)).toEqual([]);
    },
  );

  it('a run that waited does not take the thread on a server that started shutting down meanwhile', async () => {
    const w = await world();
    const holder = await w.holder();
    const run = await w.claim();
    const admitted = w.admit(
      w.contender(run, {
        waitForHolder: async () => {
          await w.mastra.shutdown();
          await w.close(holder.fence);
        },
      }),
    );
    await expect(admitted).rejects.toMatchObject({ id: EXECUTION_ABANDONED_ERROR_ID });
    expect(await w.signalRun()).toBeNull();
  });

  // A follow-up started with a stored message another run already took and answered: answering it again would answer
  // it twice.
  it('a follow-up whose stored message another run took is refused, and the thread is left as it was', async () => {
    const w = await world();
    const other = await w.holder({ signals: 1 });
    const [message] = other.sent;
    await memoryClose(w, other.fence, [message!]);

    const run = await w.claim();
    const storedInput: StoredStartInput = { signal: { id: message! } };
    await expect(w.admit(w.contender(run, { storedInput }))).rejects.toBeInstanceOf(AgentThreadLeaseConflictError);
    expect(storedInput.gone).toBe(true);
    expect(await w.signalRun()).toBeNull();
  });

  // A tool of the holder's own run started this one: the holder waits for its tool, so waiting for the holder never ends.
  it('a run started inside the holder refuses at once instead of waiting for itself', async () => {
    const w = await world();
    const holder = await w.holder();
    const run = await w.claim();
    const admitter = (await w.engine.threadAdmission(w.contender(run), 'start'))!;

    await expect(holder.fence.run(() => admitter(w.thread))).rejects.toBeInstanceOf(AgentThreadLeaseConflictError);
    expect(w.waits).toEqual([]);
    expect(await w.signalRun()).toBe(holder.runId);
  });

  // A recovery continues a run that held the thread; another run holding it now means the recovered run lost it.
  it('a recovery is refused when another run holds the thread, and takes nothing over', async () => {
    const w = await world();
    const holder = await w.holder({ agentId: 'billing' });
    await w.saveLoop(holder, 'suspended');
    await w.stop(holder.fence);

    const recovered = await w.claim();
    const entry: { threadAdmitted?: boolean } = {};
    const input = { agentId: 'support', runId: recovered.runId, state: { ...w.thread } };
    await expect(
      w.engine.beforeRecoveredRun(w.contender(recovered), input as never, { status: 'running' } as never, entry),
    ).rejects.toThrow(/was not recovered/);
    expect(entry.threadAdmitted).toBeUndefined();
    expect(await w.signalRun()).toBe(holder.runId);
    expect(w.waits).toEqual([]);
  });
});

/** The holder's close with `consumedIds`, as its end does once it answered them. */
async function memoryClose(w: Awaited<ReturnType<typeof world>>, fence: ExecutionFence, consumedIds: string[]) {
  await w.memoryStore.closeSignalRun({ ...w.thread, runId: fence.runId, consumedIds, fence: w.runFence(fence) });
}
