/**
 * A start, resume or recovery of an admitted run (see `threadAdmissionStore`) makes itself the thread's signal run
 * before input processors read history (start) or an approval is consumed (resume). A live holder is waited for once
 * with the thread's existing wait, then admission is tried again. A holder that nothing existing ever moves off the
 * thread (parked or ended on this agent, or stopped where nothing recovers it) is retired by a nonforced takeover of its
 * run claim, a raised memory fence, a revalidation and an admission that names it as the exact predecessor with its
 * committed consumed signal ids. A crashed `running` run of this agent, where its engine recovers crashed runs
 * automatically, is recovered and then waited for. Every other holder refuses the caller with the existing thread
 * conflict error.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { IMastraLogger } from '../../logger';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import type { WorkflowsStorage } from '../../storage/domains/workflows/base';
import type { RunFence } from '../../storage/run-fencing';
import type { WorkflowRunState } from '../../workflows/types';
import { AgentThreadLeaseConflictError } from '../thread-stream-runtime';
import { DurableStepIds, RECOVER_RUN_NOT_ACTIVE_ERROR_ID } from './constants';
import { EXECUTION_LEASE_TTL_MS } from './execution-fence';
import { currentRunFenceScope } from './run-fence-scope';
import { endedRunStatus, STALE_FOLLOW_UP_ERROR_ID } from './thread-admission';
import type { SignalRunAdmissionStore, StoredFollowUpInput } from './thread-admission';

type AdmitResult = Awaited<ReturnType<SignalRunAdmissionStore['tryAdmitSignalRun']>>;

/**
 * The holder's committed consumed signal ids, or `undefined` when they can't be determined. Supplied by the execution
 * engine, which knows where a parked or ended run's state lands.
 */
export type CommittedConsumedIds = (
  workflowsStore: WorkflowsStorage,
  snapshot: WorkflowRunState,
) => Promise<string[] | undefined>;

export interface ThreadAdmission {
  store: SignalRunAdmissionStore;
  workflowsStore: WorkflowsStorage;
  threadId: string;
  resourceId: string;
  fence: RunFence;
  agentId: string;
  committedConsumedIds: CommittedConsumedIds;
  /** The engine's verdict on a run of `agentId` that stopped while `running`. */
  strandedHolder: 'recover' | 'retire' | 'refuse';
  /** The thread's existing wait for a run that holds it, until that run ends. */
  waitForHolder: (runId: string) => Promise<unknown>;
  abortSignal?: AbortSignal;
  logger?: IMastraLogger;
  /** `recovery`: one attempt, no wait and no retirement (a recovery of a run that already held the thread). */
  mode?: 'start' | 'resume' | 'recovery';
  /** A follow-up's stored input, admitted only while the row is still pending or queued on the thread. */
  storedInput?: StoredFollowUpInput;
  /**
   * The existing nonforced recovery of a crashed run of the agent, for a `recover` verdict. Settles when that attempt
   * is over. Unset for a recovery's own admission, which never starts another.
   */
  recoverHolder?: (runId: string) => Promise<unknown>;
}

// Captured at load, outside any caller's run, span or delivery scope: a recovery started on contact belongs to the
// crashed run, not to the contender that found it.
const runOutsideCallerContext = AsyncLocalStorage.snapshot();

type Verdict =
  | { kind: 'wait' }
  | { kind: 'refuse'; reason: string }
  | { kind: 'recover' }
  | {
      kind: 'retire';
      reason: 'abandoned-before-checkpoint' | 'parked' | 'stopped-unrecovered' | 'ended';
      snapshot: WorkflowRunState | null;
      generation: number;
    };

/**
 * What a contender may do about `holder`, from existing facts only: its run claim and its saved loop snapshot.
 * `claimed` is set for the revalidation, when the contender itself holds the holder's claim.
 */
async function judgeHolder(holder: string, admission: ThreadAdmission, claimed: boolean): Promise<Verdict> {
  const { workflowsStore, agentId } = admission;
  const ownership = await workflowsStore.getRunOwnership({ runId: holder });
  if (ownership?.live && !claimed) return { kind: 'wait' };
  const snapshot = await workflowsStore.loadWorkflowSnapshot({
    workflowName: DurableStepIds.AGENTIC_LOOP,
    runId: holder,
  });
  const generation = ownership?.generation ?? 0;
  if (!snapshot) return { kind: 'retire', reason: 'abandoned-before-checkpoint', snapshot: null, generation };
  const input = (snapshot.context as Record<string, any> | undefined)?.input;
  if (snapshot.status === 'suspended') {
    // Another agent's parked approval keeps the thread.
    return input?.agentId === agentId
      ? { kind: 'retire', reason: 'parked', snapshot, generation }
      : { kind: 'refuse', reason: 'parked-other-agent' };
  }
  const ended = endedRunStatus(snapshot);
  if (ended) {
    // An ended run whose close did not clear the thread (its terminal delivery was abandoned) is settled as that close
    // would, from the consumed set its committed state records. Only a run whose committed state can't be read keeps
    // the thread.
    return !input?.signalsStored || (await admission.committedConsumedIds(workflowsStore, snapshot)) !== undefined
      ? { kind: 'retire', reason: 'ended', snapshot, generation }
      : { kind: 'refuse', reason: `ended-${ended}` };
  }
  // A row with no restartable input (default engine, recovery off) can never be recovered.
  if (snapshot.status === 'pending' && !input) {
    return { kind: 'retire', reason: 'abandoned-before-checkpoint', snapshot, generation };
  }
  if (snapshot.status === 'running' && input?.agentId === agentId) {
    // Nothing recovers it: it never leaves the thread otherwise.
    if (admission.strandedHolder === 'retire') {
      return { kind: 'retire', reason: 'stopped-unrecovered', snapshot, generation };
    }
    if (admission.strandedHolder === 'recover' && admission.recoverHolder && !claimed) return { kind: 'recover' };
  }
  return { kind: 'refuse', reason: `stopped-${snapshot.status}` };
}

async function consumedIdsFor(admission: ThreadAdmission, verdict: Verdict): Promise<string[] | undefined> {
  if (verdict.kind !== 'retire' || !verdict.snapshot) return [];
  const input = (verdict.snapshot.context as Record<string, any> | undefined)?.input;
  if (!input?.signalsStored) return [];
  return admission.committedConsumedIds(admission.workflowsStore, verdict.snapshot);
}

const admitArgs = (admission: ThreadAdmission) => {
  const resume = admission.mode === 'resume';
  const inputIds = !resume && admission.storedInput?.runId === admission.fence.runId ? [admission.storedInput.id] : [];
  return { ...(resume ? { resume: true } : {}), ...(inputIds.length ? { inputIds } : {}) };
};

/**
 * A nonforced takeover of a holder that existing facts show is gone, as `tryRecover` claims a run, then an admission
 * past it.
 */
async function retireAndAdmit(
  holder: string,
  observed: Extract<Verdict, { kind: 'retire' }>,
  admission: ThreadAdmission,
): Promise<AdmitResult> {
  const { store, workflowsStore, threadId, resourceId, fence, logger } = admission;
  // An aborted caller never displaces a holder, such as a parked approval.
  admission.abortSignal?.throwIfAborted();
  const claim = await workflowsStore.claimRunOwnership({
    runId: holder,
    ownerId: fence.ownerId,
    leaseMs: EXECUTION_LEASE_TTL_MS,
    expectedGeneration: observed.generation,
  });
  if (!claim.acquired) return { acquired: false, holder };
  const predecessorFence: RunFence = { runId: holder, generation: claim.record.generation, ownerId: fence.ownerId };
  try {
    // Every successful takeover fences the holder's memory writes, even when the revalidation declines.
    await (store as MemoryStorage).raiseRunFence(predecessorFence);
    const recheck = await judgeHolder(holder, admission, true);
    if (recheck.kind !== 'retire' || recheck.reason !== observed.reason) return { acquired: false, holder };
    const consumedIds = await consumedIdsFor(admission, recheck);
    // The committed consumed set is unknown: refuse rather than guess.
    if (!consumedIds) return { acquired: false, holder };
    logger?.info?.('Retiring the signal run of a thread', { threadId, holder, reason: recheck.reason });
    return await store.tryAdmitSignalRun({
      threadId,
      resourceId,
      fence,
      predecessor: { fence: predecessorFence, consumedIds },
      ...admitArgs(admission),
    });
  } finally {
    await workflowsStore.releaseRunOwnership(predecessorFence).catch(() => false);
  }
}

function refusal(admission: ThreadAdmission, holder: string, reason: string): Error {
  admission.logger?.debug?.('Thread admission refused', { threadId: admission.threadId, holder, reason });
  if (admission.mode === 'recovery') {
    return new MastraError({
      id: RECOVER_RUN_NOT_ACTIVE_ERROR_ID,
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: `Run ${admission.fence.runId} was not recovered: run ${holder} holds thread ${admission.threadId}`,
    });
  }
  return new AgentThreadLeaseConflictError(admission.fence.runId, holder);
}

function staleFollowUp(admission: ThreadAdmission): MastraError {
  return new MastraError({
    id: STALE_FOLLOW_UP_ERROR_ID,
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: `Run ${admission.fence.runId} did not start: its stored input is no longer pending on thread ${admission.threadId}`,
    details: { threadId: admission.threadId, runId: admission.fence.runId },
  });
}

/** `waiting`, ended early with the abort's reason when `signal` aborts. */
function untilAborted<T>(waiting: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return waiting;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    waiting.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Makes the caller the thread's signal run. A live holder is waited for once with the thread's existing wait, then
 * the caller tries once more. An aborted caller is still admitted to a free thread; refused, it throws the signal's
 * reason without taking over or waiting for the holder. Throws `AgentThreadLeaseConflictError` (a recovery: a
 * not-active recovery error) for a holder it may neither wait for nor retire, that the caller runs inside, or that
 * still holds the thread after the wait. Throws {@link STALE_FOLLOW_UP_ERROR_ID}, with nothing changed, when the run's
 * stored follow-up input is no longer pending or queued on the thread.
 */
export async function admitThreadRun(admission: ThreadAdmission): Promise<void> {
  const { store, threadId, resourceId, fence, abortSignal } = admission;
  // Each step is taken at most once per caller: a live holder's wait, a crashed holder's recovery, a retry after a
  // declined retirement or a changed answer.
  const taken = new Set<Verdict['kind'] | 'changed'>();
  const once = (step: Verdict['kind'] | 'changed', holder: string) => {
    if (taken.has(step)) throw refusal(admission, holder, `still-held-${step}`);
    taken.add(step);
  };
  for (;;) {
    let result = await store.tryAdmitSignalRun({ threadId, resourceId, fence, ...admitArgs(admission) });
    if (result.acquired) return;
    if (result.inputGone) throw staleFollowUp(admission);
    abortSignal?.throwIfAborted();
    // `null`: the thread's signal run changed while the store answered.
    const holder = result.holder;
    if (holder !== null) {
      if (admission.mode === 'recovery') throw refusal(admission, holder, 'held-by-another-run');
      // The caller runs inside the holder's execution (a tool of the holder's run started this one): waiting would
      // never end. Read from the execution's scope, since a caller may reuse an ended turn's request context.
      if (currentRunFenceScope()?.generationFor?.(holder) !== undefined) throw refusal(admission, holder, 'nested');
      const verdict = await judgeHolder(holder, admission, false);
      if (verdict.kind === 'refuse') throw refusal(admission, holder, verdict.reason);
      if (verdict.kind === 'retire') {
        result = await retireAndAdmit(holder, verdict, admission);
        if (result.acquired) return;
        if (result.inputGone) throw staleFollowUp(admission);
      }
      once(verdict.kind, holder);
      // A declined retirement changed hands meanwhile: try again at once.
      if (verdict.kind === 'retire') continue;
      if (verdict.kind === 'recover') {
        admission.logger?.info?.('Recovering the crashed signal run of a thread', { threadId, holder });
        const recovering = runOutsideCallerContext(() => admission.recoverHolder!(holder)).catch(error =>
          admission.logger?.warn?.('Could not recover the crashed signal run of a thread', { threadId, holder, error }),
        );
        await untilAborted(recovering, abortSignal);
      }
      await untilAborted(admission.waitForHolder(holder), abortSignal);
    } else {
      once('changed', 'another run');
    }
  }
}
