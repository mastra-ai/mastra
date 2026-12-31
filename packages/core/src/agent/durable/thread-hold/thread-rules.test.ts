/**
 * Which store gives an agent's runs their threads, and how a run gets a thread that another run holds. Everything is
 * real (engine, storage, run claims, snapshots) except how the run waits for the holder and how it is recovered.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { AGENTIC_LOOP_WORKFLOW_ID } from '../../../loop/loop-builder';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import type { WorkflowsStorage } from '../../../storage';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../../storage/domains/memory/inmemory';
import { RUN_FENCE_CONFLICT_ERROR_ID } from '../../../storage/run-fencing';
import type { WorkflowRunState } from '../../../workflows/types';
import { createSignal } from '../../signals';
import { CallMemory } from '../../thread-hold/call-memory';
import { AgentThreadLeaseConflictError } from '../../thread-stream-runtime';
import { DurableStepIds } from '../constants';
import { DefaultAgentExecutionEngine } from '../execution-engine';
import { EXECUTION_ABANDONED_ERROR_ID, ExecutionFence } from '../execution-fence';
import { CONSUMED_SIGNAL_IDS_KEY } from '../stored-signal-drain';
import { ThreadStoreLookup } from './thread-store-lookup';
import type { SignalRunAdmissionStore, StoredStartInput } from './thread-store-lookup';
import { ThreadTurn } from './thread-turn';
import type { ThreadTurnOptions } from './thread-turn';

/** Storage that looks shared between processes, as a Postgres one does. */
function sharedStorage() {
  const storage = new InMemoryStore();
  // Hides that it is in memory. A real in-memory store is never treated as shared.
  const memoryStore = new InMemoryMemory({ db: new InMemoryDB() });
  Object.defineProperty(memoryStore, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  Object.defineProperty(memoryStore, 'pendingSignalsSharedAcrossProcesses', { value: true });
  memoryStore.tryAdmitSignalRun = async () => {
    throw new Error('these tests only look the store up');
  };
  storage.stores.memory = memoryStore;

  return { storage, memoryStore };
}

/** Stays in this process, but says it reaches others, as Redis does. */
class CrossProcessPubSub extends EventEmitterPubSub {
  override get deliversAcrossProcesses() {
    return true;
  }
}

interface Server {
  mastra: Mastra;
  stores: ThreadStoreLookup;
}

function createServer(storage: InMemoryStore, pubsub?: EventEmitterPubSub): Server {
  const mastra = new Mastra({ storage, logger: false, ...(pubsub ? { pubsub } : {}) });
  return { mastra, stores: new ThreadStoreLookup() };
}

function lookUpStore({ mastra, stores }: Server, memory: MockMemory, agentPubSub = new EventEmitterPubSub()) {
  return stores.find({
    mastra,
    fixedMemory: memory,
    hasMemoryFunction: false,
    callMemory: new CallMemory({ getMemory: async () => memory }, undefined),
    buses: () => [agentPubSub],
  });
}

// Everything that starts, stops or sends to a run asks this. An outdated answer would leave some of them on the thread
// lease and others on the store.
describe('ThreadStoreLookup', () => {
  it('answers again after the memory or Mastra storage is swapped', async () => {
    const shared = sharedStorage();
    const memory = new MockMemory({ storage: shared.storage });
    const server = createServer(sharedStorage().storage);

    expect(await lookUpStore(server, memory)).toBe(shared.memoryStore);
    // No promise once it is known, so callers that must answer at once can.
    expect(lookUpStore(server, memory)).toBe(shared.memoryStore);

    memory.setStorage(new InMemoryStore());
    expect(await lookUpStore(server, memory)).toBeUndefined();

    memory.setStorage(shared.storage);
    expect(await lookUpStore(server, memory)).toBe(shared.memoryStore);

    const { storage: withoutRunClaims } = sharedStorage();
    withoutRunClaims.stores.workflows!.supportsRunFencing = () => false;
    server.mastra.setStorage(withoutRunClaims);
    expect(await lookUpStore(server, memory)).toBeUndefined();
  });

  // An in-memory store knows only the runs of its own process and database.
  it('uses the in-memory store only when memory and workflows share it and every bus stays in the process', async () => {
    const storage = new InMemoryStore();
    const memoryStore = await storage.getStore('memory');
    const memory = new MockMemory({ storage });
    const server = createServer(storage);
    expect(await lookUpStore(server, memory)).toBe(memoryStore);

    const separateMemory = new MockMemory({ storage: new InMemoryStore() });
    const serverWithSeparateMemory = createServer(new InMemoryStore());
    expect(await lookUpStore(serverWithSeparateMemory, separateMemory)).toBeUndefined();

    const otherStorage = new InMemoryStore();
    const serverOnBroker = createServer(otherStorage, new CrossProcessPubSub());
    expect(await lookUpStore(serverOnBroker, new MockMemory({ storage: otherStorage }))).toBeUndefined();

    // An agent's own pubsub can change after it was registered, so it is never part of the kept answer.
    expect(lookUpStore(server, memory, new CrossProcessPubSub())).toBeUndefined();
    expect(lookUpStore(server, memory, new EventEmitterPubSub())).toBe(memoryStore);
  });

  // Mastra without `storage` keeps run claims in memory. Another server would find the thread's run without a claim and
  // take the thread from it while it still answers.
  it('keeps the thread lease when only one of memory and workflows is shared', async () => {
    vi.resetModules();
    const otherCopy = await import('../../../storage/mock');
    const { storage: shared } = sharedStorage();
    const foreignWorkflows = new otherCopy.InMemoryStore() as unknown as InMemoryStore;

    for (const workflows of [new InMemoryStore(), foreignWorkflows]) {
      expect(await lookUpStore(createServer(workflows), new MockMemory({ storage: shared }))).toBeUndefined();
    }
    const inMemory = new MockMemory({ storage: new InMemoryStore() });
    expect(await lookUpStore(createServer(shared), inMemory)).toBeUndefined();
  });

  it('keeps the thread lease for an in-memory store that declares its signals shared across processes', async () => {
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    Object.defineProperty(memoryStore, 'pendingSignalsSharedAcrossProcesses', { value: true });

    const server = createServer(storage);
    expect(await lookUpStore(server, new MockMemory({ storage }))).toBeUndefined();
  });

  it('keeps the thread lease for in-memory stores that come from another copy of the package', async () => {
    vi.resetModules();
    const otherCopy = await import('../../../storage/mock');
    const storage = new otherCopy.InMemoryStore() as unknown as InMemoryStore;
    expect(storage).not.toBeInstanceOf(InMemoryStore);

    const server = createServer(storage);
    expect(await lookUpStore(server, new MockMemory({ storage }))).toBeUndefined();
  });

  it('reads the store once for simultaneous callers, and again after a failure', async () => {
    const shared = sharedStorage();
    const memory = new MockMemory({ storage: shared.storage });
    const server = createServer(sharedStorage().storage);
    const getStore = vi.spyOn(shared.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));

    const failed = Promise.all([lookUpStore(server, memory), lookUpStore(server, memory)]);
    await expect(failed).rejects.toThrow('storage unavailable');
    expect(getStore).toHaveBeenCalledTimes(1);

    expect(await lookUpStore(server, memory)).toBe(shared.memoryStore);
  });

  // Callers that must answer at once start a lookup and never await it.
  it('a failed lookup nobody awaits is no unhandled rejection, and a waiting caller of the same lookup still gets it', async () => {
    const shared = sharedStorage();
    const memory = new MockMemory({ storage: shared.storage });
    const server = createServer(sharedStorage().storage);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      vi.spyOn(shared.storage, 'getStore').mockRejectedValueOnce(new Error('storage unavailable'));
      const notAwaited = lookUpStore(server, memory);
      expect(notAwaited).toBeInstanceOf(Promise);
      await expect(lookUpStore(server, memory)).rejects.toThrow('storage unavailable');

      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

const claimedRuns: ExecutionFence[] = [];

afterEach(() => {
  for (const run of claimedRuns.splice(0)) run.stopHeartbeat();
});

/** A run that holds the thread. `signalIds` are the messages it took. */
interface Holder {
  run: ExecutionFence;
  agentId: string;
  signalIds: string[];
}

/** One thread of agent `support`, and the runs that want it. A run is its real claim, an `ExecutionFence`. */
class ThreadScenario {
  readonly thread = { threadId: `thread-${randomUUID()}`, resourceId: 'customer' };
  /** The holders a run waited for. */
  readonly waits: { runId: string; live: boolean }[] = [];
  readonly recoveries: { runId: string; agentId: string }[] = [];

  private constructor(
    readonly mastra: Mastra,
    readonly engine: DefaultAgentExecutionEngine,
    readonly workflows: WorkflowsStorage,
    readonly memoryStore: SignalRunAdmissionStore,
    private readonly pubsub: EventEmitterPubSub,
  ) {}

  static async create(recovery: 'auto' | 'off' = 'off') {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({ storage, pubsub, logger: false, recovery: { durableAgents: recovery } });

    const scenario = new ThreadScenario(
      mastra,
      new DefaultAgentExecutionEngine('support', mastra),
      (await storage.getStore('workflows'))!,
      (await storage.getStore('memory')) as SignalRunAdmissionStore,
      pubsub,
    );
    await scenario.#saveThread();

    return scenario;
  }

  async #saveThread() {
    const { threadId, resourceId } = this.thread;
    const date = new Date(Date.now() - 60_000);
    await this.memoryStore.saveThread({
      thread: { id: threadId, resourceId, title: '', createdAt: date, updatedAt: date },
    });
  }

  startRun(agentId = 'support') {
    return this.#claimRun({ runId: `run-${randomUUID()}`, agentId, mode: 'acquire' });
  }

  /** Continues a stopped run, as its recovery does. */
  recoverRun(runId: string, agentId: string) {
    return this.#claimRun({ runId, agentId, mode: 'recover' });
  }

  async #claimRun(claim: { runId: string; agentId: string; mode: 'acquire' | 'recover' }) {
    const run = await ExecutionFence.claim({
      ...claim,
      workflowsStore: this.workflows,
      leaseProvider: this.pubsub,
    });
    claimedRuns.push(run);
    await run.coverMemory(this.memoryStore);

    return run;
  }

  /** Starts a run that holds the thread and took `signals` messages. */
  async startHolder({ agentId = 'support', signals = 0 } = {}): Promise<Holder> {
    const run = await this.startRun(agentId);
    const taken = await this.memoryStore.tryAdmitSignalRun({ ...this.thread, fence: run.runFence! });
    expect(taken).toEqual({ acquired: true });

    const signalIds: string[] = [];
    for (let index = 0; index < signals; index++) signalIds.push(await this.#sendSignal(run.runId));
    if (signals > 0) await this.takeSignals(run);

    return { run, agentId, signalIds };
  }

  /** Starts a holder, saves its snapshot with `status`, then stops it without giving the thread back. */
  async startStoppedHolder(
    status: WorkflowRunState['status'],
    { consumed = 0, ...options }: { agentId?: string; signals?: number; consumed?: number } = {},
  ): Promise<Holder> {
    const holder = await this.startHolder(options);
    await this.#saveSnapshot(holder, status, holder.signalIds.slice(0, consumed));
    await this.stopRun(holder.run);

    return holder;
  }

  /** As `startStoppedHolder`, for a run of a plain agent. Its snapshot has another name and no input. */
  async startStoppedPlainHolder(status: WorkflowRunState['status'], options: { signals?: number } = {}) {
    const holder = await this.startHolder(options);
    const { runId } = holder.run;
    const snapshot = { runId, status, value: {}, context: {}, timestamp: Date.now() } as unknown as WorkflowRunState;
    await this.workflows.persistWorkflowSnapshot({ workflowName: AGENTIC_LOOP_WORKFLOW_ID, runId, snapshot });
    await this.stopRun(holder.run);

    return holder;
  }

  /** Stops the run as a crash does: its claim is no longer live. */
  async stopRun(run: ExecutionFence) {
    run.stopHeartbeat();
    expect(await this.workflows.releaseRunOwnership(run.runFence!)).toBe(true);
  }

  async #saveSnapshot({ run, agentId }: Holder, status: WorkflowRunState['status'], consumedIds: string[]) {
    const { runId } = run;
    const snapshot = {
      runId,
      status,
      value: {},
      context: {
        input: { agentId, runId, signalsStored: true, state: { ...this.thread } },
        __state: { [CONSUMED_SIGNAL_IDS_KEY]: consumedIds },
      },
      activePaths: [],
      activeStepsPath: {},
      suspendedPaths: {},
      resumeLabels: {},
      serializedStepGraph: [],
      timestamp: Date.now(),
    } as unknown as WorkflowRunState;

    await this.workflows.persistWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId, snapshot });
  }

  async #sendSignal(toRunId: string) {
    const message = createSignal({ type: 'user', contents: 'a signal' }).toDBMessage(this.thread);
    expect(await this.memoryStore.enqueuePendingSignal({ message, toRunId })).toBe('accepted');

    return message.id;
  }

  /** What the run's next model request would get. Rejects when another run took the thread over. */
  async takeSignals(run: ExecutionFence) {
    const messages = await this.memoryStore.claimPendingSignals({
      ...this.thread,
      runId: run.runId,
      consumedIds: [],
      fence: run.runFence!,
    });

    return messages.map(message => message.id);
  }

  /** Ends the run's hold on the thread, as its normal end does. */
  giveThreadBack(run: ExecutionFence, consumedIds: string[] = []) {
    return this.memoryStore.closeSignalRun({ ...this.thread, runId: run.runId, consumedIds, fence: run.runFence! });
  }

  holderRunId() {
    return this.memoryStore.getSignalRun({ threadId: this.thread.threadId });
  }

  /** Resolves once `run` holds the thread. By default, waiting for the holder fails the test. */
  takeThread(run: ExecutionFence, options: Partial<ThreadTurnOptions> = {}) {
    const { waitForHolder = failOnWait, recoverHolder = async () => true, ...rest } = options;

    const turn = new ThreadTurn({
      executionFence: run,
      thread: this.thread,
      mode: 'start',
      fence: run.runFence!,
      store: this.memoryStore,
      workflowsStore: this.workflows,
      mastra: this.mastra,
      agentId: 'support',
      recoversCrashedHolders: this.engine.recoversCrashedHolders(),
      waitsForNextMessage: async () => false,
      waitForHolder: async (runId, live) => {
        this.waits.push({ runId, live });
        return waitForHolder(runId, live);
      },
      recoverHolder: async (runId, agentId) => {
        this.recoveries.push({ runId, agentId });
        return recoverHolder(runId, agentId);
      },
      ...rest,
    });

    return turn.take();
  }
}

async function failOnWait() {
  throw new Error('waited for a holder it should not wait for');
}

describe('a run that wants its thread', () => {
  it('takes a free thread at once, also when its caller already aborted', async () => {
    const scenario = await ThreadScenario.create();
    const run = await scenario.startRun();

    await scenario.takeThread(run, { abortSignal: AbortSignal.abort(new Error('caller gone')) });

    expect(await scenario.holderRunId()).toBe(run.runId);
    expect(scenario.waits).toEqual([]);
  });

  it('waits for a live holder, then takes the thread once the holder gave it back', async () => {
    const scenario = await ThreadScenario.create();
    const holder = await scenario.startHolder();
    const run = await scenario.startRun();

    await scenario.takeThread(run, {
      waitForHolder: async () => {
        expect(await scenario.holderRunId()).toBe(holder.run.runId);
        await scenario.giveThreadBack(holder.run);
      },
    });

    expect(scenario.waits).toEqual([{ runId: holder.run.runId, live: true }]);
    expect(await scenario.holderRunId()).toBe(run.runId);
  });

  it('of two runs that want a free thread at once, one takes it and the other waits for it', async () => {
    const scenario = await ThreadScenario.create();
    const [a, b] = await Promise.all([scenario.startRun(), scenario.startRun()]);
    const waitForHolder = async (holderRunId: string) => {
      await scenario.giveThreadBack(holderRunId === a.runId ? a : b);
    };

    await Promise.all([scenario.takeThread(a, { waitForHolder }), scenario.takeThread(b, { waitForHolder })]);

    expect(scenario.waits).toHaveLength(1);
    const firstRunId = scenario.waits[0]!.runId;
    const secondRunId = firstRunId === a.runId ? b.runId : a.runId;
    expect(await scenario.holderRunId()).toBe(secondRunId);
  });

  // An approval may never be answered, so waiting for a parked run could last forever.
  it.each(['support', 'billing'])(
    "takes the thread over from a run of agent %s parked on an approval; the parked run's late write is refused",
    async agentId => {
      const scenario = await ThreadScenario.create();
      const parked = await scenario.startStoppedHolder('suspended', { agentId, signals: 2, consumed: 1 });
      const [, unconsumed] = parked.signalIds;

      const run = await scenario.startRun();
      await scenario.takeThread(run);

      expect(await scenario.holderRunId()).toBe(run.runId);
      expect(scenario.waits).toEqual([]);
      expect(await scenario.takeSignals(run)).toEqual([unconsumed]);
      await expect(scenario.takeSignals(parked.run)).rejects.toMatchObject({ id: RUN_FENCE_CONFLICT_ERROR_ID });
    },
  );

  // Its end was saved, but the process stopped before the run could give the thread back.
  it('takes the thread over from a run that ended without giving it back, with the signals it did not consume', async () => {
    const scenario = await ThreadScenario.create();
    const ended = await scenario.startStoppedHolder('success', { signals: 2, consumed: 1 });
    const [, unconsumed] = ended.signalIds;

    const run = await scenario.startRun();
    await scenario.takeThread(run);

    expect(await scenario.holderRunId()).toBe(run.runId);
    expect(await scenario.takeSignals(run)).toEqual([unconsumed]);
  });

  it('takes the thread over from a crashed run when recovery is off, without recovering it', async () => {
    const scenario = await ThreadScenario.create('off');
    const crashed = await scenario.startStoppedHolder('running', { agentId: 'billing', signals: 1 });

    const run = await scenario.startRun();
    await scenario.takeThread(run);

    expect(scenario.recoveries).toEqual([]);
    expect(await scenario.holderRunId()).toBe(run.runId);
    expect(await scenario.takeSignals(run)).toEqual(crashed.signalIds);
  });

  // Without a checkpoint there is nothing to recover, whatever the setting.
  it.each(['off', 'auto'] as const)(
    "with recovery '%s', takes the thread over from a run that crashed before its first checkpoint",
    async recovery => {
      const scenario = await ThreadScenario.create(recovery);
      const crashed = await scenario.startHolder({ agentId: 'billing', signals: 1 });
      await scenario.stopRun(crashed.run);

      const run = await scenario.startRun();
      await scenario.takeThread(run);

      expect(scenario.recoveries).toEqual([]);
      expect(scenario.waits).toEqual([]);
      expect(await scenario.holderRunId()).toBe(run.runId);
      expect(await scenario.takeSignals(run)).toEqual(crashed.signalIds);
    },
  );

  it("with recovery 'auto', recovers a crashed run through its own agent, then waits for it", async () => {
    const scenario = await ThreadScenario.create('auto');
    const crashed = await scenario.startStoppedHolder('running', { agentId: 'billing' });
    const crashedRunId = crashed.run.runId;

    const run = await scenario.startRun();
    await scenario.takeThread(run, {
      recoverHolder: async (runId, agentId) => {
        const recovered = await scenario.recoverRun(runId, agentId);
        await scenario.giveThreadBack(recovered);
        return true;
      },
      waitForHolder: async () => {},
    });

    expect(scenario.recoveries).toEqual([{ runId: crashedRunId, agentId: 'billing' }]);
    expect(scenario.waits).toEqual([{ runId: crashedRunId, live: false }]);
    expect(await scenario.holderRunId()).toBe(run.runId);
  });

  it("with recovery 'auto', takes the thread over from a crashed run this process can't recover", async () => {
    const scenario = await ThreadScenario.create('auto');
    const crashed = await scenario.startStoppedHolder('running', { agentId: 'billing', signals: 1 });

    const run = await scenario.startRun();
    await scenario.takeThread(run, { recoverHolder: async () => false });

    expect(scenario.recoveries).toEqual([{ runId: crashed.run.runId, agentId: 'billing' }]);
    expect(scenario.waits).toEqual([]);
    expect(await scenario.holderRunId()).toBe(run.runId);
    expect(await scenario.takeSignals(run)).toEqual(crashed.signalIds);
  });

  // The holder's process was only slow, and claims its run again just before the takeover.
  it('leaves a holder alone that came back to life before the takeover, and waits for it', async () => {
    const scenario = await ThreadScenario.create('off');
    const holder = await scenario.startStoppedHolder('running');
    const holderRunId = holder.run.runId;
    const run = await scenario.startRun();

    let revived: ExecutionFence | undefined;
    const claimRunOwnership = scenario.workflows.claimRunOwnership.bind(scenario.workflows);
    vi.spyOn(scenario.workflows, 'claimRunOwnership').mockImplementation(async claim => {
      const isTakeover = claim.runId === holderRunId && claim.ownerId === run.executionId;
      if (isTakeover && !revived) revived = await scenario.recoverRun(holderRunId, holder.agentId);
      return claimRunOwnership(claim);
    });

    await scenario.takeThread(run, {
      waitForHolder: async () => {
        expect(await scenario.holderRunId()).toBe(holderRunId);
        // Its writes still go through, so nobody took it over.
        expect(await scenario.takeSignals(revived!)).toEqual([]);
        await scenario.giveThreadBack(revived!);
      },
    });

    expect(scenario.waits).toEqual([{ runId: holderRunId, live: false }]);
    expect(await scenario.holderRunId()).toBe(run.runId);
  });

  it.each(['before it asks', 'while it reads the holder', 'while it takes over'] as const)(
    'a run aborted %s displaces nobody: a parked holder keeps the thread',
    async when => {
      const scenario = await ThreadScenario.create();
      const parked = await scenario.startStoppedHolder('suspended', { agentId: 'billing' });
      const run = await scenario.startRun();

      const caller = new AbortController();
      const abort = () => caller.abort(new Error('caller gone'));
      if (when === 'before it asks') {
        abort();
      } else if (when === 'while it takes over') {
        const raiseFence = scenario.memoryStore.raiseRunFence.bind(scenario.memoryStore);
        vi.spyOn(scenario.memoryStore, 'raiseRunFence').mockImplementationOnce(async fence => {
          abort();
          return raiseFence(fence);
        });
      } else {
        // The last read of a parked holder before the takeover.
        const loadStatus = scenario.workflows.loadWorkflowRunStatus.bind(scenario.workflows);
        vi.spyOn(scenario.workflows, 'loadWorkflowRunStatus').mockImplementation(async args => {
          abort();
          return loadStatus(args);
        });
      }

      await expect(scenario.takeThread(run, { abortSignal: caller.signal })).rejects.toThrow('caller gone');

      expect(await scenario.holderRunId()).toBe(parked.run.runId);
      expect(scenario.waits).toEqual([]);
      // Its approval can still be answered.
      const resumed = await scenario.recoverRun(parked.run.runId, 'billing');
      expect(await scenario.takeSignals(resumed)).toEqual([]);
    },
  );

  it('a run that waited does not take the thread on a server that started shutting down meanwhile', async () => {
    const scenario = await ThreadScenario.create();
    const holder = await scenario.startHolder();
    const run = await scenario.startRun();

    const taking = scenario.takeThread(run, {
      waitForHolder: async () => {
        await scenario.mastra.shutdown();
        await scenario.giveThreadBack(holder.run);
      },
    });

    await expect(taking).rejects.toMatchObject({ id: EXECUTION_ABANDONED_ERROR_ID });
    expect(await scenario.holderRunId()).toBeNull();
  });

  // Otherwise the message would be answered twice.
  it('a run started for a stored message that another run took is refused, and the thread is left as it was', async () => {
    const scenario = await ThreadScenario.create();
    const other = await scenario.startHolder({ signals: 1 });
    await scenario.giveThreadBack(other.run, other.signalIds);

    const run = await scenario.startRun();
    const storedInput: StoredStartInput = { signal: { id: other.signalIds[0]! } };

    await expect(scenario.takeThread(run, { storedInput })).rejects.toBeInstanceOf(AgentThreadLeaseConflictError);
    expect(storedInput.gone).toBe(true);
    expect(await scenario.holderRunId()).toBeNull();
  });

  // A queued message is no answer to an approval, but it is what a run parked until the next message waits for.
  it.each(['startStoppedHolder', 'startStoppedPlainHolder'] as const)(
    'a run started for a stored message takes over a parked run only when that one waits for a message (%s)',
    async startParked => {
      const scenario = await ThreadScenario.create();
      const parked = await scenario[startParked]('suspended', { signals: 1 });
      const run = await scenario.startRun();
      const storedInput: StoredStartInput = { signal: { id: parked.signalIds[0]! } };

      await expect(scenario.takeThread(run, { storedInput })).rejects.toBeInstanceOf(AgentThreadLeaseConflictError);
      expect(storedInput).toMatchObject({ deferred: true });
      expect(storedInput.gone).toBeUndefined();
      expect(await scenario.holderRunId()).toBe(parked.run.runId);

      await scenario.takeThread(run, { storedInput, waitsForNextMessage: async () => true });
      expect(await scenario.holderRunId()).toBe(run.runId);
    },
  );

  // An approval changes the snapshot of a plain run before the tool runs. When its server dies then, nobody answers it.
  it.each(['pending', 'running'] as const)(
    'a run started for a stored message takes the thread from a plain run whose approval died while %s',
    async status => {
      const scenario = await ThreadScenario.create();
      const dead = await scenario.startStoppedPlainHolder(status, { signals: 1 });
      const run = await scenario.startRun();

      await scenario.takeThread(run, { storedInput: { signal: { id: dead.signalIds[0]! } } });

      expect(await scenario.holderRunId()).toBe(run.runId);
    },
  );

  // The holder waits for its tool, and the tool would wait for the holder.
  it("a run started by a tool of the holder is refused at once instead of waiting for the holder's end", async () => {
    const scenario = await ThreadScenario.create();
    const holder = await scenario.startHolder();
    const run = await scenario.startRun();

    const takingInsideHolder = holder.run.run(() => scenario.takeThread(run));

    await expect(takingInsideHolder).rejects.toBeInstanceOf(AgentThreadLeaseConflictError);
    expect(scenario.waits).toEqual([]);
    expect(await scenario.holderRunId()).toBe(holder.run.runId);
  });

  // The recovered run held the thread before. Another holder now means that it lost it.
  it('a recovery is refused when another run holds the thread, and takes nothing over', async () => {
    const scenario = await ThreadScenario.create();
    const parked = await scenario.startStoppedHolder('suspended', { agentId: 'billing' });
    const recovered = await scenario.startRun();

    await expect(scenario.takeThread(recovered, { mode: 'recovery' })).rejects.toThrow(/was not recovered/);

    expect(await scenario.holderRunId()).toBe(parked.run.runId);
    expect(scenario.waits).toEqual([]);
  });
});
