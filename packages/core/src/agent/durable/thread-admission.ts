import { sameThreadExecution } from '@internal/core/memory';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { NoopLeaseProvider } from '../../events/pubsub';
import type { PubSub } from '../../events/pubsub';
import { reachesOtherProcesses } from '../../events/reach';
import type { IMastraLogger } from '../../logger';
import { findLatestSuspendedAutoResume } from '../../loop/suspended-run-auto-resume';
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import { unwrapMastraTracingProxy } from '../../observability/context';
import type { RequestContext } from '../../request-context';
import type {
  MemoryStorage,
  ThreadExecution,
  ThreadExecutionTransitionInput,
  ThreadExecutionTransitionResult,
} from '../../storage/domains/memory/base';
import type { WorkflowsStorage } from '../../storage/domains/workflows/base';
import type { RunFence } from '../../storage/run-fencing';
import type { WorkflowRunState } from '../../workflows/types';
import { AGENT_LEASE_TTL_MS } from '../run-ownership';
import { getSuspendedToolCalls } from '../suspended-run-snapshot';
import { DurableStepIds } from './constants';
import { ExecutionFence, getExecutionClaim, supportsRunFencing } from './execution-fence';
import { getRunRegistryEntry } from './run-registry';
import { readConsumedSignalIds } from './stored-signal-drain';
import {
  IDLE_TURN_RUN_ID_PREFIX,
  THREAD_ADMISSION_BUSY_ERROR_ID,
  THREAD_ADMISSION_PARKED_ERROR_ID,
} from './thread-admission-ids';
import { trackWaitingThreadAdmission } from './thread-admission-waits';
import type { DurableAgenticWorkflowInput } from './types';
import { resolveRunMemory } from './utils/resolve-runtime';

/*
 * Storage thread admission (COR-1713): the thread's memory storage records the one execution that
 * may write a turn to it, and a run is admitted by a compare-and-set against what it read. It is
 * selected per deployment and is off unless the Mastra instance was configured with
 * `threadCoordination: 'storage'`. An admitted run holds its thread through this record alone:
 * it takes, renews, moves and releases no thread lease, and is never stopped for losing one.
 * The in-process thread runtime still orders the turns of one process.
 */

const enabledDeployments = new WeakSet<object>();

/**
 * Turn storage thread admission on for every durable run this Mastra instance starts. Every
 * process writing to the same threads must make the same choice. Set from the Mastra config's
 * `threadCoordination: 'storage'`.
 * @internal
 */
export function enableThreadAdmission(mastra: Mastra): void {
  enabledDeployments.add(unwrapMastraTracingProxy(mastra));
}

export function isThreadAdmissionEnabled(mastra: Mastra | undefined): boolean {
  return !!mastra && enabledDeployments.has(unwrapMastraTracingProxy(mastra));
}

export {
  isIdleThreadTurn,
  isThreadAdmissionConflict,
  THREAD_ADMISSION_BUSY_ERROR_ID,
  THREAD_ADMISSION_PARKED_ERROR_ID,
} from './thread-admission-ids';
export const THREAD_ADMISSION_THREAD_NOT_FOUND_ERROR_ID = 'AGENT_THREAD_ADMISSION_THREAD_NOT_FOUND';
export const THREAD_ADMISSION_RESOURCE_MISMATCH_ERROR_ID = 'AGENT_THREAD_ADMISSION_RESOURCE_MISMATCH';
export const THREAD_ADMISSION_LOST_ERROR_ID = 'AGENT_THREAD_ADMISSION_LOST';
/** The thread is held by a run that only recovery can continue, and recovery is not automatic or did not come. */
export const THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID = 'AGENT_THREAD_ADMISSION_RECOVERY_REQUIRED';
/** The thread is held in a state this run cannot prove it may replace; `details.reason` says which. */
export const THREAD_ADMISSION_BLOCKED_ERROR_ID = 'AGENT_THREAD_ADMISSION_BLOCKED';

/** What a durable start asks preparation to admit, and where it records the admission. */
export interface ThreadAdmissionRequest {
  execution: ThreadExecution;
  /** Ends the wait: the caller's abort, the claim's loss, shutdown. */
  abortSignal?: AbortSignal;
  /** Polled while waiting, for stops that have no signal (an abort of the run by id). Returns the error to throw. */
  isAborted?: () => unknown;
  /** How the start may treat a parked run of its agent holding the thread. */
  parkedPolicy?: ParkedRunPolicy;
  /** Set by preparation once the thread records `execution`. */
  admitted?: AdmittedThread;
}

export interface AdmittedThread {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
}

/** A thread a resume took back, and what the resume replaced there. */
export interface ResumedThread extends AdmittedThread {
  previous: ThreadExecution | null;
}

/** The execution a storage-fenced claim admits. `undefined` for a lease-only claim, which cannot be admitted. */
export function threadExecutionOf(claim: {
  runId: string;
  agentId?: string;
  generation?: number;
  executionId: string;
}): ThreadExecution | undefined {
  if (claim.generation === undefined || !claim.agentId) return undefined;
  return {
    runId: claim.runId,
    agentId: claim.agentId,
    generation: claim.generation,
    ownerId: claim.executionId,
    state: 'active',
  };
}

/** The execution the run's claim on `requestContext` admits, for closes and claims made inside the run. */
export function threadExecutionFromContext(
  requestContext: RequestContext | undefined,
  runId: string,
): ThreadExecution | undefined {
  const claim = getExecutionClaim(requestContext, runId);
  return claim && threadExecutionOf({ runId, ...claim });
}

const warned = new WeakMap<object, Set<string>>();
function warnOnce(mastra: Mastra, reason: string, logger?: IMastraLogger) {
  const reasons = warned.get(mastra) ?? new Set();
  warned.set(mastra, reasons);
  if (reasons.has(reason)) return;
  reasons.add(reason);
  (logger ?? mastra.getLogger?.())?.warn?.(
    `Thread admission is enabled but ${reason}; durable runs on these threads use the thread lease instead.`,
  );
}

/**
 * The memory store that admits a writable run's thread, or `undefined` when the run uses the
 * thread lease. Decided from configuration alone: the same deployment gives every writer the
 * same answer. A store that cannot tell whether it fences rejects, so a transient failure never
 * changes the mode.
 *
 * Requires memory that creates threads without overwriting them, memory storage that admits and
 * fences, a workflows store that fences, and, when the deployment's transport reaches other
 * processes, memory storage those processes share.
 */
export async function selectThreadAdmissionStore({
  mastra,
  memory,
  logger,
  agentPubSub,
}: {
  mastra: Mastra | undefined;
  memory: MastraMemory;
  logger?: IMastraLogger;
  /** The agent's own pubsub, when it is not Mastra's. */
  agentPubSub?: PubSub;
}): Promise<MemoryStorage | undefined> {
  if (!mastra || !isThreadAdmissionEnabled(mastra)) return undefined;
  let storage: MastraMemory['storage'];
  try {
    storage = memory.storage;
  } catch {
    warnOnce(mastra, 'the memory has no storage', logger);
    return undefined;
  }
  const store = await storage.getStore('memory');
  if (!store?.supportsPendingSignals || !store.supportsThreadAdmission) {
    warnOnce(mastra, 'the memory storage does not support thread admission', logger);
    return undefined;
  }
  // Processes that each keep their own copy of the threads cannot agree on who holds one.
  const distributed =
    reachesOtherProcesses(mastra.pubsub) || (agentPubSub !== undefined && reachesOtherProcesses(agentPubSub));
  if (distributed && !store.pendingSignalsSharedAcrossProcesses) {
    warnOnce(mastra, 'the transport reaches other processes and the memory storage is not shared with them', logger);
    return undefined;
  }
  if (!(await memory.canCreateThreadIfAbsent())) {
    warnOnce(mastra, 'the memory cannot create threads without overwriting them', logger);
    return undefined;
  }
  // An abandoned admission is retired only after its run's writes are fenced, in both domains.
  if (!(await supportsRunFencing(store))) {
    warnOnce(mastra, 'the memory storage does not support run fencing', logger);
    return undefined;
  }
  const workflowsStore = await mastra.getStorage()?.getStore('workflows');
  if (!(await supportsRunFencing(workflowsStore))) {
    warnOnce(mastra, 'the workflows storage does not support run fencing', logger);
    return undefined;
  }
  return store;
}

export function admissionError(id: Uppercase<string>, text: string, details: Record<string, string>) {
  return new MastraError({ id, domain: ErrorDomain.AGENT, category: ErrorCategory.USER, text, details });
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** Wakes this process's waiters for a thread when one of its executions here closes or is retired. */
const waiters = new Map<string, Set<() => void>>();
const threadKey = (threadId: string, resourceId: string) => `${resourceId}\u0000${threadId}`;

function notifyThreadReleased(threadId: string, resourceId: string): void {
  const key = threadKey(threadId, resourceId);
  const set = waiters.get(key);
  if (!set) return;
  waiters.delete(key);
  for (const wake of set) wake();
}

export { abortWaitingThreadAdmissions } from './thread-admission-waits';

/** Compare-and-set attempts of a resume or recovery before it gives up on a thread that keeps changing. */
const MAX_TRANSITION_ATTEMPTS = 5;
const MIN_WAIT_MS = 25;
const MAX_WAIT_MS = 1_000;
/** How long an unchanged legacy run, or a run left to recovery, may hold the thread before a waiter gives up. */
export const THREAD_ADMISSION_STALE_AFTER_MS = 2 * AGENT_LEASE_TTL_MS;

/** Waits `ms`, or less when this process releases the thread. Rejects on abort. */
function waitForRelease(threadId: string, resourceId: string, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const key = threadKey(threadId, resourceId);
    const set = waiters.get(key) ?? new Set();
    waiters.set(key, set);
    const done = () => {
      clearTimeout(timer);
      set.delete(wake);
      if (set.size === 0 && waiters.get(key) === set) waiters.delete(key);
      signal.removeEventListener('abort', onAbort);
    };
    const wake = () => {
      done();
      resolve();
    };
    const onAbort = () => {
      done();
      reject(abortError(signal));
    };
    const timer = setTimeout(wake, ms);
    set.add(wake);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const TERMINAL_STATUSES = new Set(['success', 'failed', 'canceled', 'bailed', 'tripwire', 'skipped']);
const PARKED_STATUSES = new Set(['suspended', 'waiting', 'paused']);

type SnapshotClass = 'retirable' | 'parked' | 'recoverable' | 'unknown';

/**
 * What a run's saved loop state allows. Only a run that can no longer continue is retirable: one
 * with no saved state, a finished one, or an initial row its input never reached. A running row,
 * or a pending one holding its input (a start a worker may take), is left to recovery.
 */
function classifySnapshot(snapshot: WorkflowRunState | null): SnapshotClass {
  if (!snapshot || TERMINAL_STATUSES.has(snapshot.status)) return 'retirable';
  if (PARKED_STATUSES.has(snapshot.status)) return 'parked';
  if (snapshot.status === 'pending') return snapshot.context?.input === undefined ? 'retirable' : 'recoverable';
  if (snapshot.status === 'running') return 'recoverable';
  return 'unknown';
}

/** The ids of the signals a run's saved state lists as consumed. */
export function persistedConsumedSignalIds(snapshot: WorkflowRunState | null): string[] {
  if (!snapshot) return [];
  return readConsumedSignalIds((snapshot.context as Record<string, unknown> | undefined)?.__state ?? snapshot.value);
}

/**
 * The latest committed workflow state of a parked run, or `undefined` when it can't be determined.
 * Until the loop's snapshot is saved as suspended (or canceled from there), the suspended iteration's
 * state may not have reached it. While the run parks inside an iteration, the state is that
 * iteration's own run: the same run a resume continues.
 */
export async function parkedRunState(
  workflowsStore: WorkflowsStorage,
  snapshot: WorkflowRunState,
): Promise<{ state: unknown } | undefined> {
  if (snapshot.status !== 'suspended' && snapshot.status !== 'canceled') return undefined;
  const context = snapshot.context as Record<string, any>;
  const suspended = Object.entries(context).find(
    ([, result]) => result?.status === 'suspended' && result.suspendPayload?.__workflow_meta?.runId,
  );
  if (!suspended) return { state: context.__state ?? snapshot.value };
  const [workflowName, result] = suspended;
  const nested = await workflowsStore
    .loadWorkflowSnapshot({ workflowName, runId: result.suspendPayload.__workflow_meta.runId })
    .catch(() => null);
  if (!nested) return undefined;
  const nestedContext = nested.context as Record<string, any> | undefined;
  return { state: nestedContext?.__state ?? nested.value };
}

/** How a start treats a parked run of its own agent that holds its thread. */
export interface ParkedRunPolicy {
  /** The start is a turn the thread runtime starts for queued or woken input, not a direct call. */
  queuedTurn?: boolean;
  /** The agent's default `autoResumeSuspendedTools`, for a run that saved none. */
  defaultAutoResume?: boolean;
  /** The start wakes an idle thread for a signal: a live run of its agent holding the thread gets the signal instead. */
  idleWake?: boolean;
}

/**
 * Whether queued input is the next message of a parked run, as the thread runtime decides for a run parked in
 * its own process: only a run parked with auto-resume on, and not on a tool approval, which only the approval
 * APIs answer.
 */
export function parkedRunEndsForQueuedInput(snapshot: WorkflowRunState, policy?: ParkedRunPolicy): boolean {
  if (getSuspendedToolCalls(snapshot).some(call => call.requiresApproval)) return false;
  const input = (snapshot.context as Record<string, any> | undefined)?.input;
  return (
    (findLatestSuspendedAutoResume(snapshot) ??
      input?.options?.autoResumeSuspendedTools ??
      policy?.defaultAutoResume) === true
  );
}

type Reconciliation =
  | { kind: 'admitted' }
  /** The held run's claim is live: it is being driven. */
  | { kind: 'live' }
  /** Another caller is retiring it, or the thread changed: read again. */
  | { kind: 'contended' }
  /** Its saved state waits for input; `snapshot` is that state. */
  | { kind: 'parked'; snapshot: WorkflowRunState }
  | { kind: 'recoverable'; generation: number }
  | { kind: 'blocked'; reason: string };

/**
 * Decide what to do about `held`, an execution of another run, without disturbing it unless it
 * provably cannot continue. Ownership and saved state are read first, without claiming anything:
 * a live claim, a suspended run, a run recovery can continue (including a start a worker may have
 * taken) and a state this version does not know are never fenced, so waiting callers cost the run
 * nothing. Only a run whose state shows it cannot continue is claimed, pinned to the generation
 * read, so of several callers one claims it and the others see that claim and wait. Under that
 * claim memory is fenced, the state is read again, and the run is retired by replacing it with
 * `execution`, settling the signals its saved state lists as consumed. The claim is then released;
 * the release keeps the generation, so the old execution's writes stay rejected.
 */
async function reconcile({
  workflowsStore,
  memoryStore,
  held,
  replace,
}: {
  workflowsStore: WorkflowsStorage;
  memoryStore: MemoryStorage;
  held: ThreadExecution;
  replace: (consumedIds: string[]) => Promise<boolean>;
}): Promise<Reconciliation> {
  const runId = held.runId;
  const record = await workflowsStore.getRunOwnership({ runId });
  // Every admitted run was claimed: a missing record or one behind the thread's means something
  // else changed ownership, and this caller cannot prove the run is gone.
  if (!record) return { kind: 'blocked', reason: 'missing-ownership' };
  if (record.live) return { kind: 'live' };
  if (record.generation < held.generation) return { kind: 'blocked', reason: 'ownership-behind-thread' };
  const loadSnapshot = () => workflowsStore.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
  const first = await loadSnapshot();
  const seen = classifySnapshot(first);
  // A parked run is never claimed or fenced here: a resume of it compares and sets the thread's
  // record before it writes, so whichever of the two changes the record first wins.
  if (seen === 'parked') return { kind: 'parked', snapshot: first! };
  if (seen === 'recoverable') return { kind: 'recoverable', generation: record.generation };
  if (seen === 'unknown') return { kind: 'blocked', reason: 'unknown-run-status' };

  const claim = await workflowsStore.claimRunOwnership({
    runId,
    ownerId: `mastra:thread-admission:${crypto.randomUUID()}`,
    leaseMs: AGENT_LEASE_TTL_MS,
    expectedGeneration: record.generation,
  });
  if (!claim.acquired) return { kind: 'contended' };
  const fence: RunFence = { runId, generation: claim.record.generation, ownerId: claim.record.ownerId };
  try {
    // Memory holding a newer fence than this claim would still accept the old execution's writes.
    if (!(await memoryStore.raiseRunFence(fence))) return { kind: 'blocked', reason: 'memory-fence-ahead' };
    const snapshot = await loadSnapshot();
    const now = classifySnapshot(snapshot);
    if (now === 'parked') return { kind: 'parked', snapshot: snapshot! };
    if (now === 'recoverable') return { kind: 'recoverable', generation: fence.generation };
    if (now === 'unknown') return { kind: 'blocked', reason: 'unknown-run-status' };
    if (!(await replace(persistedConsumedSignalIds(snapshot)))) return { kind: 'contended' };
    // The saved state of a run that cannot continue outlives it only when its own close failed and kept it as the
    // record of what it consumed. That record is used now.
    if (snapshot) {
      for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
        await workflowsStore.deleteWorkflowRunById({ runId, workflowName, fence }).catch(() => {});
      }
    }
    return { kind: 'admitted' };
  } finally {
    await workflowsStore.releaseRunOwnership(fence).catch(() => {});
  }
}

/** What a sender needs to route input by the run storage records on a thread. */
export interface ThreadAdmissionRouting {
  store: MemoryStorage;
  /** See {@link retireEndedThreadExecution}. */
  retireEnded(
    threadId: string,
    resourceId: string,
    held: ThreadExecution,
  ): Promise<'retired' | 'contended' | 'continues'>;
  /** See {@link runWhileThreadIdle}. */
  whileIdle(threadId: string, resourceId: string, work: () => Promise<void>): Promise<IdleThreadTurn | 'busy'>;
  /** Whether `held` is another sender's short idle turn rather than a run. */
  isIdleTurn(held: ThreadExecution): boolean;
}

/** A short idle turn that holds the thread. */
export interface IdleThreadTurn {
  /** Settles with `work` once the turn gave the thread back; rejects when `work` failed or its write was fenced. */
  written: Promise<void>;
}

/**
 * Run `work` while the thread records a short turn of its own, taken only from an idle thread: a run that starts
 * meanwhile waits for it, as for any turn, and sees what `work` wrote. Resolves once the thread records the turn, with
 * `work` running behind it, or `busy`, without running `work`, when the thread is not idle. The turn has a claim like
 * a run, renewed while `work` runs, so one whose process dies is retired once the claim lapses. Memory is fenced to
 * the claim: once another sender retired the turn, its writes are rejected instead of landing after the next run read
 * the conversation.
 */
export async function runWhileThreadIdle({
  mastra,
  store,
  threadId,
  resourceId,
  agentId,
  work,
}: {
  mastra: Mastra;
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  agentId: string;
  work: () => Promise<void>;
}): Promise<IdleThreadTurn | 'busy'> {
  const workflowsStore = await mastra.getStorage()?.getStore('workflows');
  if (!workflowsStore) throw new Error('Thread admission needs a workflows store');
  const runId = `${IDLE_TURN_RUN_ID_PREFIX}${crypto.randomUUID()}`;
  const fence = await ExecutionFence.claim({
    leaseProvider: NoopLeaseProvider,
    workflowsStore,
    agentId,
    runId,
    mode: 'acquire',
    logger: mastra.getLogger(),
  });
  const settle = () => fence.settle(async () => {}).catch(() => {});
  const execution = threadExecutionOf({ runId, agentId, ...fence.claim });
  if (!execution) {
    await settle();
    throw new Error('Thread admission needs a workflows store that fences runs');
  }
  let admitted = false;
  try {
    await fence.coverMemory(store);
    const transition = await transitionAnswered(store, { threadId, resourceId, expected: null, next: execution });
    admitted = transition.status === 'applied';
  } finally {
    if (!admitted) await settle();
  }
  if (!admitted) return 'busy';
  // The turn holds the thread, and the claim, until the write ended either way.
  const written = (async () => {
    try {
      await fence.run(work);
    } finally {
      await closeThreadExecution({ store, threadId, resourceId, execution, consumedIds: [] });
      await settle();
    }
  })();
  void written.catch(() => {});
  return { written };
}

/**
 * Retire `held` from the thread when its run provably ended (its claim is not live and its saved state is
 * finished or absent), as admission does before it takes the thread, but leaving the thread idle. A held
 * marker of an ended run stays behind only when the run's close could not reach storage. Resolves
 * `retired` once the thread no longer records it, `contended` when another caller moved first, and
 * `continues` when the run may still go on (live, parked, recoverable or unknown).
 */
export async function retireEndedThreadExecution({
  mastra,
  store,
  threadId,
  resourceId,
  held,
}: {
  mastra: Mastra | undefined;
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  held: ThreadExecution;
}): Promise<'retired' | 'contended' | 'continues'> {
  const workflowsStore = await mastra?.getStorage()?.getStore('workflows');
  if (!workflowsStore) return 'continues';
  const outcome = await reconcile({
    workflowsStore,
    memoryStore: store,
    held,
    replace: async consumedIds => {
      const result = await store.transitionThreadExecution({
        threadId,
        resourceId,
        expected: held,
        next: null,
        consumedIds,
      });
      return result.status === 'applied';
    },
  });
  if (outcome.kind === 'admitted') {
    notifyThreadReleased(threadId, resourceId);
    return 'retired';
  }
  return outcome.kind === 'contended' ? 'contended' : 'continues';
}

/**
 * A transition whose answer was lost may still have committed. Read the thread once: if it records
 * `next`, it did. If that cannot be told, give the thread back with an exact conditional close, which
 * changes nothing unless `next` (an execution that has not started) is what the thread records.
 */
async function transitionAnswered(
  store: MemoryStorage,
  input: ThreadExecutionTransitionInput & { next: ThreadExecution },
  logger?: IMastraLogger,
): Promise<ThreadExecutionTransitionResult> {
  try {
    return await store.transitionThreadExecution(input);
  } catch (error) {
    const { threadId, resourceId, next } = input;
    let known = false;
    try {
      const lookup = await store.getThreadExecution({ threadId, resourceId });
      if (
        lookup.status === 'found' &&
        lookup.current.kind === 'managed' &&
        sameThreadExecution(lookup.current.execution, next)
      ) {
        return { status: 'applied', current: next, changed: true };
      }
      known = lookup.status === 'found';
    } catch {
      // Unknown: undo below.
    }
    if (!known) {
      await store
        .transitionThreadExecution({ threadId, resourceId, expected: next, next: null })
        .catch(undoError =>
          logger?.warn?.('Could not undo a thread admission whose answer was lost', { threadId, error: undoError }),
        );
    }
    throw error;
  }
}

/**
 * Admit `execution` to the thread: record it as the thread's execution once the thread is idle or
 * its execution provably cannot continue. Waits while a live execution holds the thread, re-reading
 * after this process releases the thread or after a bounded backoff, until `abortSignal` aborts or
 * `isAborted` reports a stop. Repeating an admission that already took effect changes nothing.
 *
 * Throws, rather than waiting forever, when the thread is missing or belongs to another resource,
 * when a suspended run holds it, when only recovery can free it and recovery is not automatic (or
 * did not come within `staleAfterMs`), when a writer without admission holds it longer than that,
 * and when its state cannot be proven safe to replace.
 */
export async function admitThreadExecution({
  mastra,
  store,
  threadId,
  resourceId,
  execution,
  abortSignal,
  isAborted,
  logger,
  staleAfterMs = THREAD_ADMISSION_STALE_AFTER_MS,
  parkedPolicy,
}: {
  mastra: Mastra;
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
  abortSignal?: AbortSignal;
  isAborted?: () => unknown;
  logger?: IMastraLogger;
  staleAfterMs?: number;
  /** How this start may treat a parked run of its agent; a direct call by default. */
  parkedPolicy?: ParkedRunPolicy;
}): Promise<void> {
  const workflowsStore = await mastra.getStorage()?.getStore('workflows');
  if (!workflowsStore) throw new Error('Thread admission needs a workflows store');
  const details = { threadId, resourceId, runId: execution.runId };
  const notFound = () =>
    admissionError(THREAD_ADMISSION_THREAD_NOT_FOUND_ERROR_ID, `Thread "${threadId}" no longer exists.`, details);
  const mismatch = () =>
    admissionError(
      THREAD_ADMISSION_RESOURCE_MISMATCH_ERROR_ID,
      `Thread "${threadId}" does not belong to resource "${resourceId}". A thread can only be used by the resource that owns it.`,
      details,
    );
  const blocked = (reason: string, heldByRunId: string) =>
    admissionError(
      THREAD_ADMISSION_BLOCKED_ERROR_ID,
      `Thread "${threadId}" is held by run "${heldByRunId}", which this run cannot safely replace (${reason}).`,
      { ...details, heldByRunId, reason },
    );

  const controller = new AbortController();
  const forward = () => controller.abort(abortError(abortSignal!));
  if (abortSignal?.aborted) forward();
  else abortSignal?.addEventListener('abort', forward, { once: true });
  const untrack = trackWaitingThreadAdmission(mastra, controller);
  const signal = controller.signal;
  const checkStopped = () => {
    if (signal.aborted) throw abortError(signal);
    const stopped = isAborted?.();
    if (stopped) throw stopped;
  };

  let delay = MIN_WAIT_MS;
  const wait = async () => {
    await waitForRelease(threadId, resourceId, delay, signal);
    delay = Math.min(delay * 2, MAX_WAIT_MS);
  };
  // The holder this caller has been waiting on without any change, and since when.
  let unchanged: { key: string; since: number } | undefined;
  const unchangedFor = (key: string) => {
    if (unchanged?.key !== key) unchanged = { key, since: Date.now() };
    return Date.now() - unchanged.since;
  };

  try {
    for (;;) {
      checkStopped();
      const lookup = await store.getThreadExecution({ threadId, resourceId });
      if (lookup.status === 'thread-not-found') throw notFound();
      if (lookup.status === 'resource-mismatch') throw mismatch();
      const { current } = lookup;
      if (current.kind === 'legacy') {
        // A writer that only knows the signal run holds the thread: never idle. Mixed writers are not supported, so
        // one that does not let go is reported instead of waited on forever.
        if (unchangedFor(`legacy:${current.runId}`) >= staleAfterMs) throw blocked('legacy-run', current.runId);
        await wait();
        continue;
      }

      let expected: ThreadExecution | null = null;
      if (current.kind === 'managed') {
        const held = current.execution;
        if (sameThreadExecution(held, execution)) return;
        if (held.runId === execution.runId) {
          // An earlier segment of this run: the claim this execution holds already superseded it.
          if (held.generation >= execution.generation) throw lost(execution, details);
          expected = held;
        } else {
          const replace = async (consumedIds: string[]) => {
            const result = await transitionAnswered(
              store,
              { threadId, resourceId, expected: held, next: execution, consumedIds },
              logger,
            );
            if (result.status === 'thread-not-found') throw notFound();
            if (result.status === 'resource-mismatch') throw mismatch();
            return result.status === 'applied';
          };
          const outcome = await reconcile({ workflowsStore, memoryStore: store, held, replace });
          switch (outcome.kind) {
            case 'admitted':
              logger?.warn?.('Retired the abandoned execution of a thread to admit a new run', {
                ...details,
                abandonedRunId: held.runId,
              });
              notifyThreadReleased(threadId, resourceId);
              return;
            case 'parked': {
              // A direct call of the same agent takes the thread from its parked run, as it always has. A turn
              // the thread starts for queued input takes it only from a run parked with auto-resume on, for which
              // that input is the next message: a pending approval, or a question without auto-resume, keeps the
              // thread. The parked run keeps its snapshot, so its approval or question stays answerable once the
              // thread is free again. Another agent's turn is refused.
              const mayTake =
                held.agentId === execution.agentId &&
                (!parkedPolicy?.queuedTurn || parkedRunEndsForQueuedInput(outcome.snapshot, parkedPolicy));
              const parked = mayTake ? await parkedRunState(workflowsStore, outcome.snapshot) : undefined;
              if (parked) {
                if (await replace(readConsumedSignalIds(parked.state))) {
                  notifyThreadReleased(threadId, resourceId);
                  return;
                }
                await wait();
                continue;
              }
              throw admissionError(
                THREAD_ADMISSION_PARKED_ERROR_ID,
                `Thread "${threadId}" is held by run "${held.runId}", which is waiting for input. Resume or cancel it first.`,
                { ...details, heldByRunId: held.runId, heldByAgentId: held.agentId },
              );
            }
            case 'blocked':
              throw blocked(outcome.reason, held.runId);
            case 'recoverable': {
              // Only recovery may continue the run. Wait for automatic recovery, for a bounded time; never start it.
              const waited = unchangedFor(`recover:${held.runId}:${outcome.generation}`);
              if (mastra.recoveryConfig?.durableAgents !== 'auto' || waited >= staleAfterMs) {
                throw admissionError(
                  THREAD_ADMISSION_RECOVERY_REQUIRED_ERROR_ID,
                  `Thread "${threadId}" is held by run "${held.runId}", which stopped before finishing. Recover or cancel it first.`,
                  { ...details, heldByRunId: held.runId },
                );
              }
              await wait();
              continue;
            }
            case 'live':
              // A wake lost the thread to a run of its agent that started first. That run takes the signal, as it
              // would have if the sender had seen it: the start gives the signal back before it wrote anything. A run
              // of another agent is waited for, as by any start.
              if (parkedPolicy?.idleWake && held.agentId === execution.agentId) {
                throw admissionError(
                  THREAD_ADMISSION_BUSY_ERROR_ID,
                  `Thread "${threadId}" is held by run "${held.runId}", which takes this input instead.`,
                  { ...details, heldByRunId: held.runId, heldByAgentId: held.agentId },
                );
              }
              unchanged = undefined;
              await wait();
              continue;
            case 'contended':
              await wait();
              continue;
          }
        }
      }

      const result = await transitionAnswered(store, { threadId, resourceId, expected, next: execution }, logger);
      if (result.status === 'applied') return;
      if (result.status === 'thread-not-found') throw notFound();
      if (result.status === 'resource-mismatch') throw mismatch();
      // Another writer moved first: read again.
    }
  } finally {
    abortSignal?.removeEventListener('abort', forward);
    untrack();
  }
}

function lost(execution: ThreadExecution, details: Record<string, string>) {
  return admissionError(
    THREAD_ADMISSION_LOST_ERROR_ID,
    `Run "${execution.runId}" no longer holds its thread: a newer execution of it was admitted.`,
    details,
  );
}

/** A close the run's end depends on could not reach storage; the caller retries it before dropping the run's state. */
export const THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID = 'AGENT_THREAD_EXECUTION_CLOSE_FAILED';

export function threadExecutionCloseFailed(runId: string, threadId: string | undefined, cause?: unknown) {
  return new MastraError(
    {
      id: THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID,
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.SYSTEM,
      text: `Could not give back the thread of run "${runId}"; its saved state is kept for a retry.`,
      details: { runId, ...(threadId ? { threadId } : {}) },
    },
    cause,
  );
}

export function isThreadExecutionCloseFailure(error: unknown): boolean {
  return error instanceof MastraError && error.id === THREAD_EXECUTION_CLOSE_FAILED_ERROR_ID;
}

/**
 * Close the thread's execution if it is still `execution`, settling the signals the run consumed.
 * A stale close changes nothing. Returns whether the thread no longer records `execution`: false
 * when it could not be closed, which leaves it for the next admission to reconcile. With
 * `required`, a close storage did not answer rejects instead, so the caller keeps what the close
 * reads (the run's saved state) and retries. A close that storage answered never rejects: a
 * successor or a later segment of the run holding the thread is not an outage.
 */
export async function closeThreadExecution({
  store,
  threadId,
  resourceId,
  execution,
  consumedIds,
  logger,
  required = false,
}: {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
  consumedIds: string[];
  logger?: IMastraLogger;
  required?: boolean;
}): Promise<boolean> {
  let result: ThreadExecutionTransitionResult;
  try {
    result = await store.transitionThreadExecution({
      threadId,
      resourceId,
      expected: execution,
      next: null,
      consumedIds,
    });
  } catch (error) {
    if (required) throw threadExecutionCloseFailed(execution.runId, threadId, error);
    logger?.warn?.('Could not close the thread execution of an ended run', { runId: execution.runId, threadId, error });
    return false;
  }
  if (result.status === 'applied') {
    // `changed: false` only says the thread is idle, not that this close made it so.
    if (result.changed) notifyThreadReleased(threadId, resourceId);
    return true;
  }
  if (result.status === 'conflict') {
    // The thread records another execution (a successor, or an earlier segment of this run): not this close's.
    logger?.debug?.('Did not close the thread: it records another execution', { runId: execution.runId, threadId });
    return true;
  }
  if (result.status === 'resource-mismatch') {
    logger?.warn?.('Did not close the thread: it belongs to another resource now', {
      runId: execution.runId,
      threadId,
    });
  }
  return result.status === 'thread-not-found';
}

/**
 * Record that the run's segment `execution` parked on a persisted suspension. The thread stays the
 * run's: queued input keeps waiting and only this run's resume, a new turn of the same agent or a
 * cancel moves it on. Exact to the segment, so a late park of an older segment changes nothing.
 * A park that fails leaves the thread active for the run, which admission still reads as parked
 * from the run's saved state.
 */
export async function parkThreadExecution({
  store,
  threadId,
  resourceId,
  execution,
  logger,
}: {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
  logger?: IMastraLogger;
}): Promise<boolean> {
  const active = { ...execution, state: 'active' as const };
  try {
    const result = await store.transitionThreadExecution({
      threadId,
      resourceId,
      expected: active,
      next: { ...active, state: 'parked' },
    });
    if (result.status === 'applied') return true;
    logger?.debug?.('Did not park the thread: it records another execution', { runId: execution.runId, threadId });
  } catch (error) {
    logger?.warn?.('Could not park the thread of a suspended run', { runId: execution.runId, threadId, error });
  }
  return false;
}

/**
 * A resume of a parked run takes its thread back under the resume's claim before it writes
 * anything: from an earlier segment of the run (parked, or active when its park never landed), or
 * from an idle thread when a later turn displaced the run and has ended. A thread another run
 * holds refuses the resume, which leaves the run's suspension as it is for a later resume.
 */
export async function resumeThreadExecution({
  store,
  threadId,
  resourceId,
  execution,
  logger,
}: {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
  logger?: IMastraLogger;
}): Promise<ThreadExecution | null> {
  const details = { threadId, resourceId, runId: execution.runId };
  for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
    const lookup = await store.getThreadExecution({ threadId, resourceId });
    if (lookup.status === 'thread-not-found') {
      throw admissionError(
        THREAD_ADMISSION_THREAD_NOT_FOUND_ERROR_ID,
        `Thread "${threadId}" no longer exists.`,
        details,
      );
    }
    if (lookup.status === 'resource-mismatch') {
      throw admissionError(
        THREAD_ADMISSION_RESOURCE_MISMATCH_ERROR_ID,
        `Thread "${threadId}" does not belong to resource "${resourceId}".`,
        details,
      );
    }
    const { current } = lookup;
    let expected: ThreadExecution | null = null;
    if (current.kind === 'legacy') {
      throw admissionError(
        THREAD_ADMISSION_BLOCKED_ERROR_ID,
        `Thread "${threadId}" is held by run "${current.runId}", so run "${execution.runId}" cannot resume now.`,
        { ...details, heldByRunId: current.runId, reason: 'legacy-run' },
      );
    }
    if (current.kind === 'managed') {
      const held = current.execution;
      // Only a repeat of this resume's own transition finds it there; what it replaced is unknown, so a rollback
      // leaves the thread to the next admission instead of guessing.
      if (sameThreadExecution(held, execution)) return execution;
      if (held.runId !== execution.runId) {
        throw admissionError(
          THREAD_ADMISSION_BLOCKED_ERROR_ID,
          `Thread "${threadId}" is held by run "${held.runId}", so run "${execution.runId}" cannot resume now. Its suspension stays answerable.`,
          { ...details, heldByRunId: held.runId, reason: 'held-by-another-run' },
        );
      }
      if (held.agentId !== execution.agentId || held.generation >= execution.generation) throw lost(execution, details);
      expected = held;
    }
    const result = await transitionAnswered(store, { threadId, resourceId, expected, next: execution }, logger);
    if (result.status === 'applied') return expected;
    if (result.status !== 'conflict') throw lost(execution, details);
  }
  throw admissionError(
    THREAD_ADMISSION_BLOCKED_ERROR_ID,
    `Thread "${threadId}" kept changing, so run "${execution.runId}" did not resume. Its suspension stays answerable.`,
    { ...details, reason: 'contended' },
  );
}

/**
 * Undo a resume that took the thread back and then failed before its segment ran: put back exactly what the
 * resume replaced, the parked segment, or an idle thread when a later turn had displaced the run. Changes
 * nothing when the thread moved past the resume meanwhile.
 */
export async function rollBackResumedThreadExecution({
  store,
  threadId,
  resourceId,
  execution,
  previous,
  logger,
}: {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  /** The execution the resume recorded. */
  execution: ThreadExecution;
  /** What it replaced, as `resumeThreadExecution` returned it. */
  previous: ThreadExecution | null;
  logger?: IMastraLogger;
}): Promise<void> {
  if (sameThreadExecution(previous, execution)) return;
  try {
    const result = await store.transitionThreadExecution({ threadId, resourceId, expected: execution, next: previous });
    if (result.status === 'applied' && result.changed && !previous) notifyThreadReleased(threadId, resourceId);
  } catch (error) {
    logger?.warn?.('Could not give the thread back after a failed resume', { runId: execution.runId, threadId, error });
  }
}

/**
 * Close the thread of an admitted run that is parked and being stopped (an abort or a denied
 * approval), with the consumed signals of its committed state. Run under the caller's own claim of
 * the run (`claimGeneration`), so no resume runs meanwhile: the thread then records the parked
 * segment, or an older active segment of the run whose park never landed, and that claim is newer
 * than either.
 *
 * Resolves `undefined` when the run was not admitted, and `true` when the thread no longer records
 * the run, so its snapshot may go. Every other outcome rejects with a close failure and the caller
 * keeps the snapshot: storage that did not answer, a committed state not saved yet, and a thread
 * that records a segment of the run at least as new as the caller's claim (a resume took it).
 */
export async function closeParkedThreadExecution({
  mastra,
  runId,
  claimGeneration,
}: {
  mastra: Mastra | undefined;
  runId: string;
  claimGeneration: number;
}): Promise<true | undefined> {
  let threadId: string | undefined;
  try {
    const workflowsStore = await mastra?.getStorage()?.getStore('workflows');
    if (!workflowsStore) return undefined;
    const snapshot = await workflowsStore.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
    const input = (snapshot?.context as Record<string, any> | undefined)?.input;
    if (!snapshot || !input?.threadAdmission) return undefined;
    threadId = input.state?.threadId;
    const thread = await admittedThreadOf({ mastra, runId, input });
    if (!thread) throw new Error('its memory storage could not be resolved');
    const lookup = await thread.store.getThreadExecution({ threadId: thread.threadId, resourceId: thread.resourceId });
    if (lookup.status !== 'found' || lookup.current.kind !== 'managed' || lookup.current.execution.runId !== runId) {
      return true;
    }
    const held = lookup.current.execution;
    if (held.generation >= claimGeneration) throw new Error('a newer segment of the run holds its thread');
    const committed = await parkedRunState(workflowsStore, snapshot);
    if (!committed) throw new Error('its committed state is not saved yet');
    const result = await thread.store.transitionThreadExecution({
      threadId: thread.threadId,
      resourceId: thread.resourceId,
      expected: held,
      next: null,
      consumedIds: input.signalsStored ? readConsumedSignalIds(committed.state) : [],
    });
    if (result.status === 'applied') {
      if (result.changed) notifyThreadReleased(thread.threadId, thread.resourceId);
      return true;
    }
    throw new Error('the thread changed while it was closed');
  } catch (error) {
    throw isThreadExecutionCloseFailure(error) ? error : threadExecutionCloseFailed(runId, threadId, error);
  }
}

/**
 * The thread admission of a durable run whose input says it was admitted, resolved from the memory
 * the run uses here. `undefined` when the run was not admitted or its store cannot be resolved.
 */
export async function admittedThreadOf({
  mastra,
  runId,
  input,
  requestContext,
}: {
  mastra: Mastra | undefined;
  runId: string;
  input:
    | (Partial<Pick<DurableAgenticWorkflowInput, 'agentId' | 'agentVersionId' | 'requestContextEntries'>> & {
        threadAdmission?: boolean;
        state?: Partial<Pick<DurableAgenticWorkflowInput['state'], 'threadId' | 'resourceId' | 'scopeGrant'>>;
      })
    | undefined;
  requestContext?: RequestContext;
}): Promise<Omit<AdmittedThread, 'execution'> | undefined> {
  if (!input?.threadAdmission || !mastra) return undefined;
  const { threadId, resourceId } = input.state ?? {};
  const { agentId } = input;
  if (!threadId || !resourceId || !agentId) return undefined;
  const cached = getRunRegistryEntry(runId, mastra)?.pendingSignalsStore;
  if (cached?.store.supportsThreadAdmission) return { store: cached.store, threadId, resourceId };
  const memory = await resolveRunMemory({ mastra, runId, input: { ...input, agentId }, requestContext });
  const store = memory ? await memory.storage.getStore('memory') : undefined;
  return store?.supportsThreadAdmission ? { store, threadId, resourceId } : undefined;
}

/**
 * A recovered or otherwise re-claimed run moves its thread's execution to the new claim. Only an
 * earlier generation of the same run is replaced: if the thread moved on, the run must not write.
 */
export async function advanceThreadExecution({
  store,
  threadId,
  resourceId,
  execution,
}: {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
}): Promise<void> {
  const details = { threadId, resourceId, runId: execution.runId };
  for (let attempt = 0; ; attempt++) {
    if (attempt >= MAX_TRANSITION_ATTEMPTS) throw lost(execution, details);
    const lookup = await store.getThreadExecution({ threadId, resourceId });
    if (lookup.status !== 'found' || lookup.current.kind !== 'managed') throw lost(execution, details);
    const held = lookup.current.execution;
    if (sameThreadExecution(held, execution)) return;
    if (held.runId !== execution.runId || held.agentId !== execution.agentId || held.generation >= execution.generation)
      throw lost(execution, details);
    const result = await store.transitionThreadExecution({ threadId, resourceId, expected: held, next: execution });
    if (result.status === 'applied') return;
    if (result.status !== 'conflict') throw lost(execution, details);
  }
}
