/**
 * A start, resume or recovery of an admitted run (see `threadAdmissionStore`) makes itself the thread's signal run
 * before input processors read history (start) or an approval is consumed (resume). A live holder is waited for. A
 * holder that existing facts show is gone (parked or ended on this agent, or stopped where nothing recovers it) is
 * retired by a nonforced takeover of its run claim, a raised memory fence, a revalidation, a save of a still `running`
 * holder as `failed`, and an admission that names it as the exact predecessor with its committed consumed signal ids. A crashed `running` run of this agent, where its
 * engine recovers crashed runs automatically, is recovered once per caller, without force, and then waited for. Every
 * other holder refuses the caller at once with the existing thread conflict error.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { IMastraLogger } from '../../logger';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import type { WorkflowsStorage } from '../../storage/domains/workflows/base';
import { isRunFenceConflictError } from '../../storage/run-fencing';
import type { RunFence } from '../../storage/run-fencing';
import type { WorkflowRunState } from '../../workflows/types';
import { AgentThreadLeaseConflictError } from '../thread-stream-runtime';
import { DurableStepIds, RECOVER_RUN_NOT_ACTIVE_ERROR_ID } from './constants';
import { currentRunFenceScope } from './run-fence-scope';
import { endedRunStatus, parseRunSnapshot, STALE_FOLLOW_UP_ERROR_ID } from './thread-admission';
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
  /** Whether a run of `agentId` that stopped while `running` is continued without a caller. */
  crashedRunsRecover: boolean;
  abortSignal?: AbortSignal;
  logger?: IMastraLogger;
  /** `recovery`: one attempt, no wait and no retirement (a recovery of a run that already held the thread). */
  mode?: 'start' | 'resume' | 'recovery';
  /** A follow-up's stored input, admitted only while the row is still pending or queued on the thread. */
  storedInput?: StoredFollowUpInput;
  /**
   * Set where the agent's engine recovers crashed runs automatically (default engine, `recovery.durableAgents:
   * 'auto'`): starts the existing nonforced recovery of a crashed run of the agent, from that run's own stored input
   * and context. Settles when that attempt is over, or no longer waited for.
   */
  recoverHolder?: (runId: string) => Promise<unknown>;
}

// Captured at load, outside any caller's run, span or delivery scope: a recovery started on contact belongs to the
// crashed run, not to the contender that found it.
const runOutsideCallerContext = AsyncLocalStorage.snapshot();

const MAX_WAIT_DELAY_MS = 500;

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
    // An ended run whose close did not clear the thread (its terminal delivery was abandoned, or its process died
    // first) is settled as that close would, from the consumed set its committed state records. Only a run whose
    // committed state can't be read keeps the thread.
    return !input?.signalsStored || (await admission.committedConsumedIds(workflowsStore, snapshot)) !== undefined
      ? { kind: 'retire', reason: 'ended', snapshot, generation }
      : { kind: 'refuse', reason: `ended-${ended}` };
  }
  // A row with no restartable input (default engine, recovery off) can never be recovered.
  if (snapshot.status === 'pending' && !input) {
    return { kind: 'retire', reason: 'abandoned-before-checkpoint', snapshot, generation };
  }
  // A `running` row of this agent whose claim lapsed, where nothing recovers such runs: the resume of an approval
  // saves `running`, and nothing ends it after a crash.
  if (snapshot.status === 'running' && input?.agentId === agentId && !admission.crashedRunsRecover) {
    return { kind: 'retire', reason: 'stopped-unrecovered', snapshot, generation };
  }
  // A `running` checkpoint of this agent whose claim lapsed, where the engine recovers such runs: recovered, never
  // retired, so the turn it was taking finishes before the caller's.
  if (snapshot.status === 'running' && input && input.agentId === agentId && admission.recoverHolder && !claimed) {
    return { kind: 'recover' };
  }
  // Recoverable, or another agent's: never retired here, and never waited for, since nothing here makes it end.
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
 * Saves a retired holder whose loop snapshot is still `running` as `failed`, under the takeover's claim and before the
 * admission past it, so recovery treats it as the ended run it is. Only the status and error change: the committed
 * state, and the consumed ids in it, stay readable for a contender that admits after a crash here. A parked holder
 * stays suspended and answerable. Resolves `false` when the snapshot changed since the revalidation, or when the
 * takeover's claim was superseded meanwhile, as the admission past it would decline.
 */
async function endRetiredRun(
  admission: ThreadAdmission,
  holder: string,
  verdict: Extract<Verdict, { kind: 'retire' }>,
  fence: RunFence,
): Promise<boolean> {
  if (verdict.snapshot?.status !== 'running') return true;
  const { workflowsStore, threadId } = admission;
  const workflowName = DurableStepIds.AGENTIC_LOOP;
  const error = {
    name: 'Error',
    message:
      verdict.reason === 'stopped-unrecovered'
        ? `Run ${holder} stopped and nothing recovers it; run ${admission.fence.runId} took thread ${threadId} from it.`
        : `Run ${holder} failed and its end was not saved; run ${admission.fence.runId} took thread ${threadId} from it.`,
  };
  try {
    if (workflowsStore.supportsConcurrentUpdates()) {
      const updated = await workflowsStore.updateWorkflowState({
        workflowName,
        runId: holder,
        opts: { status: 'failed', error, expectedStatus: 'running' },
        fence,
      });
      return updated !== undefined;
    }
    // Stores without concurrent updates rewrite the snapshot, as the cancel of a parked run does. Only storage v1
    // snapshots are rewritten whole; a v2 run is read through its header.
    const run = await workflowsStore.getWorkflowRunById({ runId: holder, workflowName });
    const snapshot = parseRunSnapshot(run);
    if (!run || run.storageVersion === 2 || snapshot?.status !== 'running') return false;
    const written = await workflowsStore.persistWorkflowSnapshot({
      workflowName,
      runId: holder,
      resourceId: run.resourceId,
      snapshot: { ...snapshot, status: 'failed', error },
      expectedStatus: 'running',
      fence,
    });
    return written !== false;
  } catch (cause) {
    if (isRunFenceConflictError(cause)) return false;
    throw cause;
  }
}

/** A nonforced takeover of a holder that existing facts show is gone, then an admission past it. */
async function retireAndAdmit(
  holder: string,
  observed: Extract<Verdict, { kind: 'retire' }>,
  admission: ThreadAdmission,
): Promise<AdmitResult> {
  const { store, workflowsStore, threadId, resourceId, fence, logger } = admission;
  const ownerId = `thread-admission:${fence.runId}:${fence.generation}`;
  // The last point before the takeover changes anything: an aborted caller never displaces a holder, such as a parked
  // approval. Once claimed, the retirement completes; it makes only storage calls.
  admission.abortSignal?.throwIfAborted();
  const claim = await workflowsStore.claimRunOwnership({
    runId: holder,
    ownerId,
    leaseMs: 30_000,
    expectedGeneration: observed.generation,
  });
  if (!claim.acquired) return { acquired: false, holder };
  const predecessorFence: RunFence = { runId: holder, generation: claim.record.generation, ownerId };
  try {
    // Every successful takeover fences the holder's memory writes, even when the revalidation declines.
    await (store as MemoryStorage).raiseRunFence(predecessorFence);
    const recheck = await judgeHolder(holder, admission, true);
    if (recheck.kind !== 'retire' || recheck.reason !== observed.reason) return { acquired: false, holder };
    const consumedIds = await consumedIdsFor(admission, recheck);
    // The committed consumed set is unknown: refuse rather than guess.
    if (!consumedIds) return { acquired: false, holder };
    logger?.info?.('Retiring the signal run of a thread', { threadId, holder, reason: recheck.reason });
    if (!(await endRetiredRun(admission, holder, recheck, predecessorFence))) return { acquired: false, holder };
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

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Makes the caller the thread's signal run. Waits while a live run holds the thread, until it is admitted or
 * `abortSignal` aborts. An aborted caller is still admitted to a free thread; refused, it throws the signal's reason
 * without taking over or waiting for the holder. Throws `AgentThreadLeaseConflictError` (a recovery: a not-active recovery error) for a holder
 * it may neither wait for nor retire, or that the caller runs inside. Throws {@link STALE_FOLLOW_UP_ERROR_ID}, with
 * nothing changed, when the run's stored follow-up input is no longer pending or queued on the thread.
 */
export async function admitThreadRun(admission: ThreadAdmission): Promise<void> {
  const { store, threadId, resourceId, fence, abortSignal } = admission;
  let wait = 25;
  let declinedHolder: string | undefined;
  // The one recovery this caller started, and whether it is still in progress.
  let recovery: { holder: string; pending: boolean } | undefined;
  for (;;) {
    // A free thread admits even an aborted caller, which then aborts as a run, as it does without admission. A
    // refused caller that has been aborted gives up before it judges, retires, or waits for the holder.
    let result = await store.tryAdmitSignalRun({ threadId, resourceId, fence, ...admitArgs(admission) });
    if (result.acquired) return;
    if (result.inputGone) throw staleFollowUp(admission);
    abortSignal?.throwIfAborted();
    const holder = result.holder;
    // `null`: the thread's signal run changed while the store answered. Try again after the delay.
    if (holder !== null) {
      if (admission.mode === 'recovery') throw refusal(admission, holder, 'held-by-another-run');
      // The caller runs inside the holder's execution (a tool of the holder's run started this one): waiting would
      // never end. Read from the execution's scope, since a caller may reuse an ended turn's request context.
      if (currentRunFenceScope()?.generationFor?.(holder) !== undefined) throw refusal(admission, holder, 'nested');
      const verdict = await judgeHolder(holder, admission, false);
      if (verdict.kind === 'refuse') throw refusal(admission, holder, verdict.reason);
      if (verdict.kind === 'recover') {
        if (!recovery) {
          // Once per caller, and not awaited: the recovery is the crashed run's, and the caller's abort only ends
          // the caller's own wait. Once recovered, the run's live claim makes the caller wait for its turn to end.
          abortSignal?.throwIfAborted();
          const started = { holder, pending: true };
          recovery = started;
          admission.logger?.info?.('Recovering the crashed signal run of a thread', { threadId, holder });
          void runOutsideCallerContext(() => Promise.resolve().then(() => admission.recoverHolder!(holder)))
            .catch(error =>
              admission.logger?.warn?.('Could not recover the crashed signal run of a thread', {
                threadId,
                holder,
                error,
              }),
            )
            .finally(() => (started.pending = false));
        } else if (recovery.holder !== holder || !recovery.pending) {
          // The recovery this caller started is over and the run is still stopped, or another crashed run took the
          // thread: refuse rather than start recoveries in a loop.
          throw refusal(admission, holder, 'stopped-running');
        }
      } else if (verdict.kind === 'retire') {
        result = await retireAndAdmit(holder, verdict, admission);
        if (result.acquired) return;
        if (result.inputGone) throw staleFollowUp(admission);
        // Declined once, another contender may have retired it first or it changed since it was judged. Declined
        // again for the same holder, its committed state stays unknown: refuse rather than poll a gone run.
        if (declinedHolder === holder) throw refusal(admission, holder, `retire-declined-${verdict.reason}`);
        declinedHolder = holder;
      }
    }
    await delay(wait, abortSignal);
    wait = Math.min(wait * 2, MAX_WAIT_DELAY_MS);
  }
}
