import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { MemoryStorage, ThreadExecution, WorkflowsStorage } from '../../storage';
import { InMemoryStore } from '../../storage/mock';
import { RUN_FENCE_CONFLICT_ERROR_ID } from '../../storage/run-fencing';
import type { WorkflowRunState } from '../../workflows/types';
import { Agent } from '../agent';
import { AGENT_LEASE_TTL_MS } from '../run-ownership';
import { createSignal } from '../signals';
import { DurableStepIds } from './constants';
import {
  THREAD_ADMISSION_BLOCKED_ERROR_ID,
  THREAD_ADMISSION_PARKED_ERROR_ID,
  THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID,
  THREAD_ADMISSION_RESOURCE_MISMATCH_ERROR_ID,
  THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID,
  abortWaitingThreadAdmissions,
  admitThreadExecution,
  advanceThreadExecution,
  closeParkedThreadExecution,
  closeThreadExecution,
  enableThreadAdmission,
  parkThreadExecution,
  resumeThreadExecution,
  retireEndedThreadExecution,
  rollBackResumedThreadExecution,
  runWhileThreadIdle,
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

  it("a run waiting for approval keeps the thread from another agent's turn, and the caller is told why", async () => {
    const crashed = await crashedRun('parked-run', { status: 'suspended' });
    const error = await admit({ ...execution('run-2', 1), agentId: 'billing-agent' }).catch(e => e);
    expect(error.id).toBe(THREAD_ADMISSION_PARKED_ERROR_ID);
    expect(await current()).toEqual({ kind: 'managed', execution: crashed });
    expect(await generationOf('parked-run')).toBe(crashed.generation);
  });

  it('a new turn of the same agent takes the thread from its parked run, whose question stays answerable', async () => {
    const parkedRun = await crashedRun('parked-run');
    const parked: ThreadExecution = { ...parkedRun, state: 'parked' };
    await memory.transitionThreadExecution({ threadId, resourceId, expected: parkedRun, next: parked });
    for (const id of ['answered', 'unanswered']) {
      const signal = createSignal({ id, type: 'user-message', contents: id });
      await memory.enqueuePendingSignal({
        message: signal.toDBMessage({ threadId, resourceId }),
        toRunId: 'parked-run',
      });
    }
    await memory.claimPendingSignals({ threadId, runId: 'parked-run', consumedIds: [], execution: parked });
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: 'parked-run',
      snapshot: {
        runId: 'parked-run',
        status: 'suspended',
        value: {},
        context: { __state: { consumedSignalIds: ['answered'] } },
        activePaths: [],
        serializedStepGraph: [],
        suspendedPaths: {},
        waitingPaths: {},
        resumeLabels: {},
        timestamp: Date.now(),
      } as unknown as WorkflowRunState,
    });

    const next = await runningExecution('run-2');
    await admit(next);
    expect(await current()).toEqual({ kind: 'managed', execution: next });
    // What the parked run consumed is settled; what it took and never answered is the new turn's.
    const taken = await memory.claimPendingSignals({ threadId, runId: 'run-2', consumedIds: [], execution: next });
    expect(taken.map(row => row.id)).toEqual(['unanswered']);
    // The parked run is never fenced, and its suspension is kept.
    expect(await generationOf('parked-run')).toBe(parked.generation);
    expect(
      await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId: 'parked-run' }),
    ).toMatchObject({ status: 'suspended' });

    // Its answer waits for the new turn, which the resume never runs beside, then takes the thread back.
    const resumed = execution('parked-run', parked.generation + 1, 'resume');
    await expect(
      resumeThreadExecution({ store: memory, threadId, resourceId, execution: resumed }),
    ).rejects.toMatchObject({ id: THREAD_ADMISSION_BLOCKED_ERROR_ID, details: { reason: 'held-by-another-run' } });
    await closeThreadExecution({ store: memory, threadId, resourceId, execution: next, consumedIds: ['unanswered'] });
    await resumeThreadExecution({ store: memory, threadId, resourceId, execution: resumed });
    expect(await current()).toEqual({ kind: 'managed', execution: resumed });
  });

  it('a resume moves a parked run to its own claim, and the parked segment can no longer close it', async () => {
    const parkedRun = await crashedRun('parked-run', { status: 'suspended' });
    const parked: ThreadExecution = { ...parkedRun, state: 'parked' };
    expect(await parkThreadExecution({ store: memory, threadId, resourceId, execution: parkedRun })).toBe(true);
    expect(await current()).toEqual({ kind: 'managed', execution: parked });

    const resumed = execution('parked-run', parked.generation + 1, 'resume');
    await resumeThreadExecution({ store: memory, threadId, resourceId, execution: resumed });
    expect(await current()).toEqual({ kind: 'managed', execution: resumed });
    // A late park or close of the parked segment is stale, and storage answering so is not an outage to retry.
    expect(await parkThreadExecution({ store: memory, threadId, resourceId, execution: parkedRun })).toBe(false);
    await expect(
      closeThreadExecution({ store: memory, threadId, resourceId, execution: parked, consumedIds: [], required: true }),
    ).resolves.toBe(true);
    expect(await current()).toEqual({ kind: 'managed', execution: resumed });
  });

  /** A run parked on a suspended tool call, with what that call waits for. */
  const parkedRunOnThread = async (runId: string, waitsFor: { approval?: boolean; autoResume?: boolean } = {}) => {
    const crashed = await crashedRun(runId);
    const parked: ThreadExecution = { ...crashed, state: 'parked' };
    await memory.transitionThreadExecution({ threadId, resourceId, expected: crashed, next: parked });
    const suspendPayload = waitsFor.approval
      ? { requireToolApproval: { toolCallId: 'call-1', toolName: 'refund', args: {} } }
      : { toolCallId: 'call-1', toolName: 'ask', __autoResumeSuspendedTools: waitsFor.autoResume ?? false };
    await workflows.persistWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId,
      snapshot: {
        runId,
        status: 'suspended',
        value: {},
        context: { 'tool-step': { status: 'suspended', suspendPayload }, input: { threadAdmission: true } },
        activePaths: [],
        serializedStepGraph: [],
        suspendedPaths: {},
        waitingPaths: {},
        resumeLabels: {},
        timestamp: Date.now(),
      } as unknown as WorkflowRunState,
    });
    return parked;
  };

  it.each([
    ['a pending approval', { approval: true }, false],
    ['a question without auto-resume', { autoResume: false }, false],
    ['a question with auto-resume', { autoResume: true }, true],
  ])(
    'queued input takes the thread from a run parked on %s only when it is its next message',
    async (_, waitsFor, takes) => {
      const parked = await parkedRunOnThread('parked-run', waitsFor);
      const next = await runningExecution('queued-turn');
      const admitting = admitThreadExecution({
        mastra,
        store: memory,
        threadId,
        resourceId,
        execution: next,
        parkedPolicy: { queuedTurn: true },
      });
      if (takes) {
        await admitting;
        expect(await current()).toEqual({ kind: 'managed', execution: next });
      } else {
        await expect(admitting).rejects.toMatchObject({ id: THREAD_ADMISSION_PARKED_ERROR_ID });
        expect(await current()).toEqual({ kind: 'managed', execution: parked });
      }
      // A direct call of the same agent takes it either way, and the suspension stays answerable.
      if (!takes) {
        const direct = await runningExecution('direct-turn');
        await admit(direct);
        expect(await current()).toEqual({ kind: 'managed', execution: direct });
      }
      expect(
        await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId: 'parked-run' }),
      ).toMatchObject({ status: 'suspended' });
    },
  );

  it('a resume that fails before its segment runs puts the thread back exactly as it found it', async () => {
    const parked = await parkedRunOnThread('parked-run');
    const resumed = execution('parked-run', parked.generation + 1, 'resume');
    const previous = await resumeThreadExecution({ store: memory, threadId, resourceId, execution: resumed });
    expect(previous).toEqual(parked);
    await rollBackResumedThreadExecution({ store: memory, threadId, resourceId, execution: resumed, previous });
    expect(await current()).toEqual({ kind: 'managed', execution: parked });

    // Displaced, then the later turn ended: a failed resume leaves the thread idle again.
    const direct = await runningExecution('direct-turn');
    await admit(direct);
    await closeThreadExecution({ store: memory, threadId, resourceId, execution: direct, consumedIds: [] });
    const again = execution('parked-run', parked.generation + 2, 'resume-2');
    const idle = await resumeThreadExecution({ store: memory, threadId, resourceId, execution: again });
    expect(idle).toBeNull();
    // A rollback after the thread moved on changes nothing.
    const later = execution('parked-run', parked.generation + 3, 'resume-3');
    await resumeThreadExecution({ store: memory, threadId, resourceId, execution: later });
    await rollBackResumedThreadExecution({ store: memory, threadId, resourceId, execution: again, previous: idle });
    expect(await current()).toEqual({ kind: 'managed', execution: later });
    await rollBackResumedThreadExecution({ store: memory, threadId, resourceId, execution: later, previous: again });
    await rollBackResumedThreadExecution({ store: memory, threadId, resourceId, execution: again, previous: null });
    expect(await current()).toEqual({ kind: 'idle' });
  });

  describe('closing a parked run that is being stopped', () => {
    const agentId = AGENT_ID;
    const setUpAgent = async () => {
      const memoryInstance = new MockMemory({ storage });
      const agent = new Agent({
        id: agentId,
        name: agentId,
        instructions: 'help',
        model: 'openai/gpt-4o',
        memory: memoryInstance,
      });
      await mastra.shutdown?.();
      mastra = new Mastra({ storage, logger: false, agents: { [agentId]: agent } });
    };
    const persistInput = async (runId: string) => {
      const snapshot = (await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId }))!;
      await workflows.persistWorkflowSnapshot({
        workflowName: DurableStepIds.AGENTIC_LOOP,
        runId,
        snapshot: {
          ...snapshot,
          context: { ...snapshot.context, input: { agentId, threadAdmission: true, state: { threadId, resourceId } } },
        } as WorkflowRunState,
      });
    };
    /** The stopping caller's own claim of the run, newer than every segment of it. */
    const stopClaim = async (runId: string) =>
      (await workflows.claimRunOwnership({ runId, ownerId: 'stopper', leaseMs: 60_000 })).record!.generation;

    it('closes the thread under its own claim, even when the park never landed', async () => {
      await setUpAgent();
      const crashed = await crashedRun('parked-run', { status: 'suspended' });
      await persistInput('parked-run');
      const claimGeneration = await stopClaim('parked-run');
      expect(await current()).toEqual({ kind: 'managed', execution: crashed });
      await expect(closeParkedThreadExecution({ mastra, runId: 'parked-run', claimGeneration })).resolves.toBe(true);
      expect(await current()).toEqual({ kind: 'idle' });
    });

    it('keeps the thread, and rejects, when a newer segment of the run holds it', async () => {
      await setUpAgent();
      const parked = await parkedRunOnThread('parked-run');
      await persistInput('parked-run');
      const resumed = execution('parked-run', parked.generation + 5, 'resume');
      await resumeThreadExecution({ store: memory, threadId, resourceId, execution: resumed });
      await expect(
        closeParkedThreadExecution({ mastra, runId: 'parked-run', claimGeneration: parked.generation + 1 }),
      ).rejects.toMatchObject({ id: THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID });
      expect(await current()).toEqual({ kind: 'managed', execution: resumed });
    });

    it('wraps a failed read of the thread as a close failure', async () => {
      await setUpAgent();
      await parkedRunOnThread('parked-run');
      await persistInput('parked-run');
      const lookup = memory.getThreadExecution.bind(memory);
      memory.getThreadExecution = async () => {
        throw new Error('connection reset');
      };
      try {
        await expect(
          closeParkedThreadExecution({ mastra, runId: 'parked-run', claimGeneration: await stopClaim('parked-run') }),
        ).rejects.toMatchObject({ id: THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID });
      } finally {
        memory.getThreadExecution = lookup;
      }
    });
  });

  it('a held run that already ended is retired with its leftover state, a live one is kept', async () => {
    const live = await runningExecution('live-run');
    await memory.transitionThreadExecution({ threadId, resourceId, expected: null, next: live });
    expect(await retireEndedThreadExecution({ mastra, store: memory, threadId, resourceId, held: live })).toBe(
      'continues',
    );
    await closeThreadExecution({ store: memory, threadId, resourceId, execution: live, consumedIds: [] });

    // Its close never reached storage: the marker and the finished snapshot were left behind.
    const ended = await crashedRun('ended-run', { status: 'success' });
    expect(await retireEndedThreadExecution({ mastra, store: memory, threadId, resourceId, held: ended })).toBe(
      'retired',
    );
    expect(await current()).toEqual({ kind: 'idle' });
    expect(
      await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId: 'ended-run' }),
    ).toBeNull();
  });

  it('a short idle turn keeps starts out while it writes, and never runs while a run holds the thread', async () => {
    const order: string[] = [];
    const started = Promise.withResolvers<void>();
    let release!: () => void;
    // The turn is answered once it holds the thread, while its write still runs.
    const turn = await runWhileThreadIdle({
      mastra,
      store: memory,
      threadId,
      resourceId,
      agentId: AGENT_ID,
      work: async () => {
        order.push('persist');
        started.resolve();
        await new Promise<void>(resolve => (release = resolve));
      },
    });
    if (turn === 'busy') throw new Error('the thread was idle');
    await started.promise;
    const next = await runningExecution('run-2');
    const admitted = admit(next).then(() => order.push('admitted'));
    await expect(
      runWhileThreadIdle({ mastra, store: memory, threadId, resourceId, agentId: AGENT_ID, work: async () => {} }),
    ).resolves.toBe('busy');
    release();
    await turn.written;
    await admitted;
    expect(order).toEqual(['persist', 'admitted']);
    await expect(
      runWhileThreadIdle({ mastra, store: memory, threadId, resourceId, agentId: AGENT_ID, work: async () => {} }),
    ).resolves.toBe('busy');
  });

  describe('an idle write slower than its claim', () => {
    /** An idle turn whose write waits on `gate`, then saves a note the next run must read or never see. */
    const slowIdleWrite = () => {
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const note = createSignal({ id: 'note', type: 'user-message', contents: 'note: for later' });
      const writing = runWhileThreadIdle({
        mastra,
        store: memory,
        threadId,
        resourceId,
        agentId: AGENT_ID,
        work: async () => {
          entered.resolve();
          await gate.promise;
          await memory.saveMessages({ messages: [note.toDBMessage({ threadId, resourceId })] });
        },
      }).then(turn => (turn === 'busy' ? Promise.reject(new Error('the thread was idle')) : turn.written));
      void writing.catch(() => {});
      return { entered: entered.promise, release: gate.resolve, writing };
    };
    const heldTurn = async () => {
      const held = await current();
      if (!('kind' in held) || held.kind !== 'managed') throw new Error('the idle turn does not hold the thread');
      return held.execution;
    };
    const savedNotes = async () =>
      (await memory.listMessages({ threadId, perPage: false })).messages.filter(message => message.id === 'note');

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps the thread while the write runs, so another sender cannot retire it', async () => {
      vi.useFakeTimers();
      const { entered, release, writing } = slowIdleWrite();
      await entered;
      const held = await heldTurn();
      // Storage answers slowly for several lease lengths; the claim is renewed meanwhile.
      await vi.advanceTimersByTimeAsync(3 * AGENT_LEASE_TTL_MS);
      expect(await retireEndedThreadExecution({ mastra, store: memory, threadId, resourceId, held })).toBe('continues');
      expect(await current()).toEqual({ kind: 'managed', execution: held });
      release();
      await writing;
      expect(await savedNotes()).toHaveLength(1);
      expect(await current()).toEqual({ kind: 'idle' });
    });

    it('a write that outlives a takeover is rejected instead of landing after the next run started', async () => {
      vi.useFakeTimers();
      const { entered, release, writing } = slowIdleWrite();
      await entered;
      const held = await heldTurn();
      // The sender's process stalls: no renewal runs while the store's clock passes the claim's expiry.
      vi.setSystemTime(Date.now() + 2 * AGENT_LEASE_TTL_MS);
      expect(await retireEndedThreadExecution({ mastra, store: memory, threadId, resourceId, held })).toBe('retired');
      const next = await runningExecution('run-2');
      await admit(next);
      release();
      await expect(writing).rejects.toMatchObject({ id: RUN_FENCE_CONFLICT_ERROR_ID });
      expect(await savedNotes()).toEqual([]);
      expect(await current()).toEqual({ kind: 'managed', execution: next });
    });
  });

  it('a close the run depends on rejects when storage does not answer, so the caller keeps its state', async () => {
    const held = await runningExecution('run-1');
    await admit(held);
    const transition = memory.transitionThreadExecution.bind(memory);
    memory.transitionThreadExecution = async () => {
      throw new Error('connection reset');
    };
    try {
      await expect(
        closeThreadExecution({ store: memory, threadId, resourceId, execution: held, consumedIds: [], required: true }),
      ).rejects.toMatchObject({ id: THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID });
      await expect(
        closeThreadExecution({ store: memory, threadId, resourceId, execution: held, consumedIds: [] }),
      ).resolves.toBe(false);
    } finally {
      memory.transitionThreadExecution = transition;
    }
    expect(await current()).toEqual({ kind: 'managed', execution: held });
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
