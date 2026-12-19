/**
 * The retirement's save of a still `running` holder as `failed`, against the in-memory workflows store's real claims,
 * fences and storage v2 runs. The memory side records what the admission was asked to do.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import { WorkflowsInMemory } from '../../storage/domains/workflows/inmemory';
import type { WorkflowRunHeader } from '../../storage/domains/workflows/journal';
import { isRunFenceConflictError } from '../../storage/run-fencing';
import type { WorkflowRunState } from '../../workflows/types';
import { admitThreadRun } from './admit-thread-run';
import type { ThreadAdmission } from './admit-thread-run';
import { DurableStepIds } from './constants';
import type { SignalRunAdmissionStore } from './thread-admission';

const LOOP = DurableStepIds.AGENTIC_LOOP;
const input = { __workflowKind: 'durable-agent', agentId: 'support', runId: 'old' };

const snapshot = (overrides: Partial<WorkflowRunState> = {}): WorkflowRunState =>
  ({
    runId: 'old',
    status: 'running',
    value: {},
    context: { input },
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    waitingPaths: {},
    timestamp: 1,
    ...overrides,
  }) as WorkflowRunState;

/** A thread held by run `old` of `support`, stopped while `running` where nothing recovers it. */
async function stoppedHolder(storage: 'v1' | 'v2') {
  const workflows = new WorkflowsInMemory({ db: new InMemoryDB() });
  if (storage === 'v1') {
    await workflows.persistWorkflowSnapshot({ workflowName: LOOP, runId: 'old', snapshot: snapshot() });
  } else {
    const { context: _context, value: _value, ...header } = snapshot();
    await workflows.writeWorkflowRunCheckpoint({
      workflowName: LOOP,
      runId: 'old',
      header: header as WorkflowRunHeader,
      steps: { input: input as any },
      state: {},
    });
  }
  // Its execution's claim lapsed.
  await workflows.claimRunOwnership({ runId: 'old', ownerId: 'dead', leaseMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 5));
  const admitted: Array<{ predecessor?: unknown }> = [];
  const store = {
    raiseRunFence: async () => true,
    tryAdmitSignalRun: async (args: { predecessor?: unknown }) => {
      if (!args.predecessor) return { acquired: false, holder: 'old' };
      admitted.push(args);
      return { acquired: true };
    },
  } as unknown as SignalRunAdmissionStore & MemoryStorage;
  const admission = (abortSignal?: AbortSignal): ThreadAdmission => ({
    store,
    workflowsStore: workflows,
    threadId: 'thread',
    resourceId: 'customer',
    fence: { runId: 'new', generation: 1, ownerId: 'new-execution' },
    agentId: 'support',
    committedConsumedIds: async () => [],
    crashedRunsRecover: false,
    abortSignal,
  });
  const status = async () => (await workflows.loadWorkflowSnapshot({ workflowName: LOOP, runId: 'old' }))?.status;
  return { workflows, admitted, admission, status };
}

describe('retiring a holder that stopped while running', () => {
  it('saves it as failed, then admits past it', async () => {
    const { admitted, admission, status } = await stoppedHolder('v1');
    await admitThreadRun(admission());
    expect(await status()).toBe('failed');
    expect(admitted).toHaveLength(1);
  });

  // Another execution claims the holder between the takeover's claim and its write: the store rejects the write as
  // fenced. The caller waits for that execution like for any live holder, instead of failing with a storage error.
  it('declines when its claim on the holder is superseded before the write', async () => {
    const { workflows, admitted, admission, status } = await stoppedHolder('v1');
    const update = workflows.updateWorkflowState.bind(workflows);
    workflows.updateWorkflowState = async args => {
      await workflows.claimRunOwnership({ runId: 'old', ownerId: 'recovery', leaseMs: 30_000, force: true });
      return update(args);
    };
    const waiting = new AbortController();
    const admitting = admitThreadRun(admission(waiting.signal));
    // The holder is live again, so the caller waits for it.
    await new Promise(resolve => setTimeout(resolve, 200));
    waiting.abort(new Error('stopped waiting'));
    const error = await admitting.catch(cause => cause);
    expect(isRunFenceConflictError(error)).toBe(false);
    expect(error).toMatchObject({ message: 'stopped waiting' });
    expect(await status()).toBe('running');
    expect(admitted).toEqual([]);
  });

  describe('on a workflows store without concurrent updates', () => {
    it('rewrites a storage v1 snapshot as failed, then admits past it', async () => {
      const { workflows, admitted, admission, status } = await stoppedHolder('v1');
      workflows.supportsConcurrentUpdates = () => false;
      await admitThreadRun(admission());
      expect(await status()).toBe('failed');
      expect(admitted).toHaveLength(1);
    });

    // A v1 row would sit under the run's v2 header, which every reader reads first, so nothing would see it.
    it('declines a storage v2 run, leaving it as it was', async () => {
      const { workflows, admitted, admission, status } = await stoppedHolder('v2');
      workflows.supportsConcurrentUpdates = () => false;
      const waiting = new AbortController();
      const admitting = admitThreadRun(admission(waiting.signal));
      const error = await admitting.catch(cause => cause);
      expect(error).toMatchObject({ name: 'AgentThreadLeaseConflictError' });
      expect(await status()).toBe('running');
      expect(
        (await workflows.getWorkflowRunById({ runId: 'old', workflowName: LOOP, storageVersion: 1 })) ?? null,
      ).toBeNull();
      expect(admitted).toEqual([]);
    });
  });
});
