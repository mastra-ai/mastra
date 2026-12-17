import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { MemoryStorage, ThreadExecution, WorkflowsStorage } from '../../storage';
import { InMemoryStore } from '../../storage/mock';
import type { WorkflowRunState } from '../../workflows/types';
import { createSignal } from '../signals';
import { DurableStepIds } from './constants';
import {
  THREAD_ADMISSION_BLOCKED_ERROR_ID,
  THREAD_ADMISSION_PARKED_ERROR_ID,
  THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID,
  THREAD_ADMISSION_RESOURCE_MISMATCH_ERROR_ID,
  abortWaitingThreadAdmissions,
  admitThreadExecution,
  advanceThreadExecution,
  closeThreadExecution,
  enableThreadAdmission,
  selectThreadAdmissionStore,
} from './thread-admission';
import { prepareAdmittedThread } from './thread-admission-preparation';

// Thread admission internals with no model in the loop: what a crashed or stale execution leaves
// on a thread, and whether the next run may take it. Real in-memory storage, no mocks.

const AGENT_ID = 'support-agent';

function execution(runId: string, generation: number, ownerId = `owner-${runId}-${generation}`): ThreadExecution {
  return { runId, agentId: AGENT_ID, generation, ownerId, state: 'active' };
}

/** A transport that, like a broker, delivers to other processes. */
class BrokerLikePubSub extends EventEmitterPubSub {
  override get deliversAcrossProcesses(): boolean {
    return true;
  }
}

describe('thread admission', () => {
  let storage: InMemoryStore;
  let mastra: Mastra;
  let memory: MemoryStorage;
  let workflows: WorkflowsStorage;
  let threadId: string;
  const resourceId = 'customer-1';

  const setUp = async (config: ConstructorParameters<typeof Mastra>[0] = {}) => {
    storage = new InMemoryStore();
    mastra = new Mastra({ storage, logger: false, ...config });
    memory = (await storage.getStore('memory'))!;
    workflows = (await storage.getStore('workflows'))!;
    threadId = randomUUID();
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: '', createdAt: new Date(), updatedAt: new Date() },
    });
  };

  beforeEach(() => setUp());

  afterEach(async () => {
    await mastra.shutdown?.();
  });

  const admit = (next: ThreadExecution, options: { abortSignal?: AbortSignal; staleAfterMs?: number } = {}) =>
    admitThreadExecution({ mastra, store: memory, threadId, resourceId, execution: next, ...options });

  const current = async () => {
    const lookup = await memory.getThreadExecution({ threadId, resourceId });
    return lookup.status === 'found' ? lookup.current : lookup;
  };

  const abortAfter = (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('gave up')), ms);
    return controller.signal;
  };

  /** The execution of a run that is claimed and running, as a durable start holds it while admitted. */
  const runningExecution = async (runId: string) => {
    const claim = await workflows.claimRunOwnership({ runId, ownerId: `owner-${runId}`, leaseMs: 60_000 });
    if (!claim.acquired) throw new Error('claim failed');
    return execution(runId, claim.record.generation, claim.record.ownerId);
  };

  /** A run that was admitted and whose process then died: its claim lapses without a release. */
  const crashedRun = async (runId: string, snapshot?: Partial<WorkflowRunState>) => {
    const claim = await workflows.claimRunOwnership({ runId, ownerId: 'dead-process', leaseMs: 1 });
    if (!claim.acquired) throw new Error('claim failed');
    const crashed = execution(runId, claim.record.generation, 'dead-process');
    await memory.raiseRunFence({ runId, generation: crashed.generation, ownerId: crashed.ownerId });
    const result = await memory.transitionThreadExecution({ threadId, resourceId, expected: null, next: crashed });
    expect(result.status).toBe('applied');
    if (snapshot) {
      await workflows.persistWorkflowSnapshot({
        workflowName: DurableStepIds.AGENTIC_LOOP,
        runId,
        snapshot: {
          runId,
          status: 'running',
          value: {},
          context: {},
          activePaths: [],
          serializedStepGraph: [],
          suspendedPaths: {},
          waitingPaths: {},
          resumeLabels: {},
          timestamp: Date.now(),
          ...snapshot,
        } as WorkflowRunState,
      });
    }
    await new Promise(resolve => setTimeout(resolve, 5));
    return crashed;
  };

  const generationOf = async (runId: string) => (await workflows.getRunOwnership({ runId }))!.generation;

  it('a second turn waits for the first turn on the thread and is admitted once it closes', async () => {
    const first = await runningExecution('run-1');
    const second = await runningExecution('run-2');
    await admit(first);

    let admitted = false;
    const waiting = admit(second).then(() => (admitted = true));
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(admitted).toBe(false);
    expect(await current()).toEqual({ kind: 'managed', execution: first });
    // Waiting on a live run never touches its claim.
    expect(await workflows.getRunOwnership({ runId: 'run-1' })).toMatchObject({
      generation: first.generation,
      ownerId: first.ownerId,
      live: true,
    });

    await expect(
      closeThreadExecution({ store: memory, threadId, resourceId, execution: first, consumedIds: [] }),
    ).resolves.toBe(true);
    await waiting;
    expect(await current()).toEqual({ kind: 'managed', execution: second });
  });

  it('repeating an admission whose answer was lost changes nothing', async () => {
    const first = execution('run-1', 1);
    await admit(first);
    await admit(first);
    expect(await current()).toEqual({ kind: 'managed', execution: first });
  });

  it('an admission whose write committed but whose answer was lost still admits the run', async () => {
    const original = memory.transitionThreadExecution.bind(memory);
    memory.transitionThreadExecution = async input => {
      await original(input);
      throw new Error('connection reset');
    };
    const next = execution('run-1', 1);
    await admit(next);
    expect(await current()).toEqual({ kind: 'managed', execution: next });
  });

  it('an admission whose outcome cannot be read is given back, so the thread is not left held', async () => {
    const originalTransition = memory.transitionThreadExecution.bind(memory);
    const originalLookup = memory.getThreadExecution.bind(memory);
    let failNext = true;
    memory.transitionThreadExecution = async input => {
      const result = await originalTransition(input);
      if (failNext) {
        failNext = false;
        throw new Error('connection reset');
      }
      return result;
    };
    let lookups = 0;
    memory.getThreadExecution = async args => {
      // The first read is the admission's own; the read after the lost answer fails too.
      if (++lookups === 2) throw new Error('connection reset');
      return originalLookup(args);
    };
    await expect(admit(execution('run-1', 1))).rejects.toThrow('connection reset');
    memory.getThreadExecution = originalLookup;
    expect(await current()).toEqual({ kind: 'idle' });
  });

  it('a caller that stops waiting leaves the thread to the run holding it', async () => {
    const first = await runningExecution('run-1');
    await admit(first);
    await expect(admit(execution('run-2', 1), { abortSignal: abortAfter(30) })).rejects.toThrow('gave up');
    expect(await current()).toEqual({ kind: 'managed', execution: first });
  });

  it('shutdown stops a caller waiting for the thread', async () => {
    await admit(await runningExecution('run-1'));
    const waiting = admit(execution('run-2', 1));
    setTimeout(() => abortWaitingThreadAdmissions(mastra, new Error('shutting down')), 30);
    await expect(waiting).rejects.toThrow('shutting down');
  });

  it('refuses a thread of another resource without saying whose it is', async () => {
    const error = await admitThreadExecution({
      mastra,
      store: memory,
      threadId,
      resourceId: 'someone-else',
      execution: execution('run-1', 1),
    }).catch(e => e);
    expect(error.id).toBe(THREAD_ADMISSION_RESOURCE_MISMATCH_ERROR_ID);
    expect(error.message).not.toContain(resourceId);
  });

  it('a run whose process died before saving anything no longer blocks the thread', async () => {
    const crashed = await crashedRun('crashed-run');
    const next = execution('run-2', 1);
    await admit(next);
    expect(await current()).toEqual({ kind: 'managed', execution: next });
    // The crashed execution was fenced before it was retired: its late writes are rejected.
    expect(await generationOf('crashed-run')).toBe(crashed.generation + 1);
    // And its late close cannot touch its successor.
    await closeThreadExecution({ store: memory, threadId, resourceId, execution: crashed, consumedIds: [] });
    expect(await current()).toEqual({ kind: 'managed', execution: next });
  });

  it('a finished run whose close was lost is retired with the signals it consumed settled', async () => {
    const crashed = await crashedRun('finished-run');
    // The run took two signals; its saved state shows it answered one of them.
    for (const id of ['answered', 'unanswered']) {
      const signal = createSignal({ id, type: 'user-message', contents: id });
      await memory.enqueuePendingSignal({
        message: signal.toDBMessage({ threadId, resourceId }),
        toRunId: 'finished-run',
      });
    }
    const taken = await memory.claimPendingSignals({
      threadId,
      runId: 'finished-run',
      consumedIds: [],
      execution: crashed,
    });
    expect(taken.map(row => row.id).sort()).toEqual(['answered', 'unanswered']);
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: 'finished-run',
      snapshot: {
        runId: 'finished-run',
        status: 'success',
        value: {},
        context: { __state: { consumedSignalIds: ['answered'] } } as any,
        activePaths: [],
        serializedStepGraph: [],
        suspendedPaths: {},
        waitingPaths: {},
        resumeLabels: {},
        timestamp: Date.now(),
      } as WorkflowRunState,
    });

    const next = execution('run-2', 1);
    await admit(next);
    // Only the signal the run never answered reaches the next run.
    const pending = await memory.claimPendingSignals({ threadId, runId: 'run-2', consumedIds: [], execution: next });
    expect(pending.map(row => row.id)).toEqual(['unanswered']);
  });

  it('of several callers finding an abandoned run, one retires it and the generation moves once', async () => {
    const crashed = await crashedRun('crashed-run');
    const callers = await Promise.all(['run-a', 'run-b', 'run-c'].map(runningExecution));
    const controller = new AbortController();
    const results = callers.map(next =>
      admit(next, { abortSignal: controller.signal }).then(
        () => next,
        () => undefined,
      ),
    );
    // The winner holds the thread; the others wait on its live claim.
    await expect.poll(async () => (await current()) as unknown).toMatchObject({ kind: 'managed' });
    await new Promise(resolve => setTimeout(resolve, 50));
    controller.abort();
    const admitted = (await Promise.all(results)).filter(Boolean);
    expect(admitted).toHaveLength(1);
    expect(await current()).toEqual({ kind: 'managed', execution: admitted[0] });
    expect(await generationOf('crashed-run')).toBe(crashed.generation + 1);
  });

  it('a crashed run that recovery can restart is never fenced, and callers are told to recover it', async () => {
    const crashed = await crashedRun('recoverable-run', {
      status: 'running',
      context: { input: { runId: 'recoverable-run' } } as WorkflowRunState['context'],
    });
    const errors = await Promise.all(
      [admit(execution('run-2', 1)), admit(execution('run-3', 1))].map(p => p.catch(e => e)),
    );
    expect(errors.map(error => error.id)).toEqual([
      THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID,
      THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID,
    ]);
    expect(await current()).toEqual({ kind: 'managed', execution: crashed });
    // Untouched: recovery claims it at the generation it crashed with.
    expect(await workflows.getRunOwnership({ runId: 'recoverable-run' })).toMatchObject({
      generation: crashed.generation,
      ownerId: 'dead-process',
    });
  });

  it('with automatic recovery, a caller waits a bounded time for recovery and then reports it', async () => {
    await mastra.shutdown?.();
    await setUp({ recovery: { durableAgents: 'auto' } });
    const crashed = await crashedRun('recoverable-run', { status: 'running', context: { input: {} } as any });
    const started = Date.now();
    const error = await admit(execution('run-2', 1), { staleAfterMs: 120 }).catch(e => e);
    expect(error.id).toBe(THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(await generationOf('recoverable-run')).toBe(crashed.generation);
  });

  it('a start a worker may still take, a pending row holding its input, is never fenced', async () => {
    const crashed = await crashedRun('pending-run', { status: 'pending', context: { input: { runId: 'x' } } as any });
    const error = await admit(execution('run-2', 1)).catch(e => e);
    expect(error.id).toBe(THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID);
    expect(await generationOf('pending-run')).toBe(crashed.generation);
  });

  it('a run waiting for approval keeps the thread and the caller is told why', async () => {
    const crashed = await crashedRun('parked-run', { status: 'suspended' });
    const error = await admit(execution('run-2', 1)).catch(e => e);
    expect(error.id).toBe(THREAD_ADMISSION_PARKED_ERROR_ID);
    expect(await current()).toEqual({ kind: 'managed', execution: crashed });
    expect(await generationOf('parked-run')).toBe(crashed.generation);
  });

  it('a run with an unknown status is not replaced', async () => {
    const crashed = await crashedRun('odd-run', { status: 'some-new-status' as any });
    const error = await admit(execution('run-2', 1)).catch(e => e);
    expect(error).toMatchObject({ id: THREAD_ADMISSION_BLOCKED_ERROR_ID, details: { reason: 'unknown-run-status' } });
    expect(await generationOf('odd-run')).toBe(crashed.generation);
  });

  it('a held run without an ownership record is reported, not retired', async () => {
    const orphan = execution('orphan-run', 5);
    await memory.transitionThreadExecution({ threadId, resourceId, expected: null, next: orphan });
    const error = await admit(execution('run-2', 1)).catch(e => e);
    expect(error).toMatchObject({ id: THREAD_ADMISSION_BLOCKED_ERROR_ID, details: { reason: 'missing-ownership' } });
    expect(await current()).toEqual({ kind: 'managed', execution: orphan });
  });

  it('a run whose memory fence is newer than its claim is reported, not retired', async () => {
    const crashed = await crashedRun('ahead-run');
    await memory.raiseRunFence({ runId: 'ahead-run', generation: crashed.generation + 100, ownerId: 'elsewhere' });
    const error = await admit(execution('run-2', 1)).catch(e => e);
    expect(error).toMatchObject({ id: THREAD_ADMISSION_BLOCKED_ERROR_ID, details: { reason: 'memory-fence-ahead' } });
    expect(await current()).toEqual({ kind: 'managed', execution: crashed });
  });

  it('a run whose claim is still live is never displaced', async () => {
    const live = await runningExecution('live-run');
    await memory.transitionThreadExecution({ threadId, resourceId, expected: null, next: live });
    await expect(admit(execution('run-2', 1), { abortSignal: abortAfter(100) })).rejects.toThrow('gave up');
    expect(await current()).toEqual({ kind: 'managed', execution: live });
    expect(await workflows.getRunOwnership({ runId: 'live-run' })).toMatchObject({
      generation: live.generation,
      ownerId: live.ownerId,
      live: true,
    });
  });

  it('a run started by a writer without admission is never treated as idle, and one that stays is reported', async () => {
    await memory.setSignalRun({ threadId, runId: 'legacy-run' });
    await expect(admit(execution('run-2', 1), { abortSignal: abortAfter(80) })).rejects.toThrow('gave up');
    const error = await admit(execution('run-3', 1), { staleAfterMs: 100 }).catch(e => e);
    expect(error).toMatchObject({ id: THREAD_ADMISSION_BLOCKED_ERROR_ID, details: { reason: 'legacy-run' } });
    expect(await current()).toEqual({ kind: 'legacy', runId: 'legacy-run' });
  });

  it('recovery moves the thread to its claim, and the crashed generation can no longer close it', async () => {
    const crashed = await crashedRun('recovered-run', { status: 'running', context: { input: {} } as any });
    const recovered = execution('recovered-run', crashed.generation + 1, 'recovery');
    await advanceThreadExecution({ store: memory, threadId, resourceId, execution: recovered });
    expect(await current()).toEqual({ kind: 'managed', execution: recovered });

    await closeThreadExecution({ store: memory, threadId, resourceId, execution: crashed, consumedIds: [] });
    expect(await current()).toEqual({ kind: 'managed', execution: recovered });

    // An older claim cannot take the thread back.
    await expect(
      advanceThreadExecution({ store: memory, threadId, resourceId, execution: crashed }),
    ).rejects.toMatchObject({ id: 'AGENT_THREAD_ADMISSION_LOST' });

    await closeThreadExecution({ store: memory, threadId, resourceId, execution: recovered, consumedIds: [] });
    expect(await current()).toEqual({ kind: 'idle' });
  });

  it('recovery refuses a run whose thread was given to another run', async () => {
    await crashedRun('retired-run');
    await admit(execution('run-2', 1));
    await expect(
      advanceThreadExecution({ store: memory, threadId, resourceId, execution: execution('retired-run', 9) }),
    ).rejects.toMatchObject({ id: 'AGENT_THREAD_ADMISSION_LOST' });
  });
});

describe('preparing an admitted thread', () => {
  const setUp = async () => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({ storage, logger: false });
    const memory = new MockMemory({ storage });
    const store = (await storage.getStore('memory'))!;
    const workflows = (await storage.getStore('workflows'))!;
    return { mastra, memory, store, workflows };
  };

  it('a caller without write permission is refused before it creates the thread or waits for it', async () => {
    const { mastra, memory, store } = await setUp();
    const threadId = randomUUID();
    const error = await prepareAdmittedThread({
      mastra,
      memory,
      store,
      request: { execution: execution('run-1', 1) },
      threadId,
      resourceId: 'customer-1',
      agentName: 'support',
      authorizeWrite: async () => {
        throw new Error('forbidden');
      },
    }).catch(e => e);
    expect(error.message).toBe('forbidden');
    expect(await store.getThreadById({ threadId })).toBeNull();
    await mastra.shutdown?.();
  });

  it('a caller that waited reads the thread as it is once admitted', async () => {
    const { mastra, memory, store, workflows } = await setUp();
    const threadId = randomUUID();
    const resourceId = 'customer-1';
    await memory.createThreadIfAbsent({ threadId, resourceId, title: 'before' });
    const claim = await workflows.claimRunOwnership({ runId: 'run-1', ownerId: 'owner', leaseMs: 60_000 });
    const holder = execution('run-1', claim.record!.generation, 'owner');
    await store.transitionThreadExecution({ threadId, resourceId, expected: null, next: holder });

    const request = { execution: execution('run-2', 1) };
    const preparing = prepareAdmittedThread({
      mastra,
      memory,
      store,
      request,
      threadId,
      resourceId,
      title: 'ignored: the thread exists',
      agentName: 'support',
      authorizeWrite: async () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    // The turn in progress renames the thread, then ends.
    await store.updateThread({ id: threadId, title: 'after', metadata: { topic: 'refund' } });
    await closeThreadExecution({ store, threadId, resourceId, execution: holder, consumedIds: [] });
    const thread = await preparing;
    expect(thread).toMatchObject({ title: 'after', metadata: { topic: 'refund' } });
    expect(request).toMatchObject({ admitted: { threadId, execution: request.execution } });
    await mastra.shutdown?.();
  });
});

describe('thread admission topology', () => {
  const select = async ({
    broker,
    sharedMemory,
    customSave,
  }: {
    broker: boolean;
    sharedMemory: boolean;
    customSave?: boolean;
  }) => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({
      storage,
      logger: false,
      ...(broker ? { pubsub: new BrokerLikePubSub() } : {}),
    });
    enableThreadAdmission(mastra);
    const memoryStore = (await storage.getStore('memory'))!;
    if (sharedMemory) Object.defineProperty(memoryStore, 'pendingSignalsSharedAcrossProcesses', { get: () => true });
    const memory = new MockMemory({ storage });
    if (customSave) memory.saveThread = async ({ thread }) => thread;
    try {
      return await selectThreadAdmissionStore({ mastra, memory });
    } finally {
      await mastra.shutdown?.();
    }
  };

  it('one process with in-memory storage admits through it', async () => {
    expect(await select({ broker: false, sharedMemory: false })).toBeDefined();
  });

  it('a transport reaching other processes with memory only this process sees does not opt in', async () => {
    expect(await select({ broker: true, sharedMemory: false })).toBeUndefined();
  });

  it('a transport reaching other processes with memory storage they share opts in', async () => {
    expect(await select({ broker: true, sharedMemory: true })).toBeDefined();
  });

  it('a memory that saves threads its own way does not opt in, so its logic is never skipped', async () => {
    expect(await select({ broker: false, sharedMemory: false, customSave: true })).toBeUndefined();
  });

  it('is off unless enabled', async () => {
    const storage = new InMemoryStore();
    const mastra = new Mastra({ storage, logger: false });
    expect(await selectThreadAdmissionStore({ mastra, memory: new MockMemory({ storage }) })).toBeUndefined();
  });
});
