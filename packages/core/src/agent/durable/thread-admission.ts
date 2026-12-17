import { sameThreadExecution } from '@internal/core/memory';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { PubSub } from '../../events/pubsub';
import { reachesOtherProcesses } from '../../events/reach';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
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
import { DurableStepIds } from './constants';
import { getExecutionClaim, supportsRunFencing } from './execution-fence';
import { getRunRegistryEntry } from './run-registry';
import { readConsumedSignalIds } from './stored-signal-drain';
import { trackWaitingThreadAdmission } from './thread-admission-waits';
import type { DurableAgenticWorkflowInput } from './types';
import { resolveRunMemory } from './utils/resolve-runtime';

/*
 * Storage thread admission (COR-1713): the thread's memory storage records the one execution that
 * may write a turn to it, and a run is admitted by a compare-and-set against what it read. It is
 * selected per deployment and is off unless `enableThreadAdmission` was called for the Mastra
 * instance. The thread lease and the in-process thread runtime keep running beside it; removing
 * them for admitted runs is a later step.
 */

const enabledDeployments = new WeakSet<object>();

/**
 * Turn storage thread admission on for every durable run this Mastra instance starts. Every
 * process writing to the same threads must make the same choice.
 * @internal Not public until the lease-free path is complete.
 */
export function enableThreadAdmission(mastra: Mastra): void {
  enabledDeployments.add(mastra);
}

export function isThreadAdmissionEnabled(mastra: Mastra | undefined): boolean {
  return !!mastra && enabledDeployments.has(mastra);
}

export const THREAD_ADMISSION_PARKED_ERROR_ID = 'AGENT_THREAD_ADMISSION_PARKED';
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
  /** Set by preparation once the thread records `execution`. */
  admitted?: AdmittedThread;
}

export interface AdmittedThread {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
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

type Reconciliation =
  | { kind: 'admitted' }
  /** The held run's claim is live: it is being driven. */
  | { kind: 'live' }
  /** Another caller is retiring it, or the thread changed: read again. */
  | { kind: 'contended' }
  | { kind: 'parked' }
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
  const seen = classifySnapshot(await loadSnapshot());
  if (seen === 'parked') return { kind: 'parked' };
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
    if (now === 'parked') return { kind: 'parked' };
    if (now === 'recoverable') return { kind: 'recoverable', generation: fence.generation };
    if (now === 'unknown') return { kind: 'blocked', reason: 'unknown-run-status' };
    return (await replace(persistedConsumedSignalIds(snapshot))) ? { kind: 'admitted' } : { kind: 'contended' };
  } finally {
    await workflowsStore.releaseRunOwnership(fence).catch(() => {});
  }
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
          const outcome = await reconcile({
            workflowsStore,
            memoryStore: store,
            held,
            replace: async consumedIds => {
              const result = await transitionAnswered(
                store,
                { threadId, resourceId, expected: held, next: execution, consumedIds },
                logger,
              );
              if (result.status === 'thread-not-found') throw notFound();
              if (result.status === 'resource-mismatch') throw mismatch();
              return result.status === 'applied';
            },
          });
          switch (outcome.kind) {
            case 'admitted':
              logger?.warn?.('Retired the abandoned execution of a thread to admit a new run', {
                ...details,
                abandonedRunId: held.runId,
              });
              notifyThreadReleased(threadId, resourceId);
              return;
            case 'parked':
              throw admissionError(
                THREAD_ADMISSION_PARKED_ERROR_ID,
                `Thread "${threadId}" is held by run "${held.runId}", which is waiting for input. Resume or cancel it first.`,
                { ...details, heldByRunId: held.runId },
              );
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

/**
 * Close the thread's execution if it is still `execution`, settling the signals the run consumed.
 * A stale close changes nothing. Returns whether the thread no longer records `execution`: false
 * when it could not be closed, which leaves it for the next admission to reconcile.
 */
export async function closeThreadExecution({
  store,
  threadId,
  resourceId,
  execution,
  consumedIds,
  logger,
}: {
  store: MemoryStorage;
  threadId: string;
  resourceId: string;
  execution: ThreadExecution;
  consumedIds: string[];
  logger?: IMastraLogger;
}): Promise<boolean> {
  try {
    const result = await store.transitionThreadExecution({
      threadId,
      resourceId,
      expected: execution,
      next: null,
      consumedIds,
    });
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
    return result.status === 'thread-not-found';
  } catch (error) {
    logger?.warn?.('Could not close the thread execution of an ended run', { runId: execution.runId, threadId, error });
    return false;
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
  for (;;) {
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
