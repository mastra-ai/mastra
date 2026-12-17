/**
 * Thread admission rules shared by every storage adapter, so a stored execution is read, compared
 * and written the same way everywhere. The types are re-exported by `@mastra/core/storage`.
 */

/**
 * The execution a thread's signal run belongs to when it was admitted through
 * `transitionThreadExecution`. `runId` is the thread's signal run; `generation`
 * and `ownerId` are the run's `RunFence` identity for the current segment.
 * @experimental
 */
export interface ThreadExecution {
  runId: string;
  agentId: string;
  generation: number;
  ownerId: string;
  /** `parked` while the run waits, for example on a suspended tool call. */
  state: 'active' | 'parked';
}

/**
 * A thread's signal run as admission sees it:
 * - `idle`: no signal run.
 * - `managed`: a signal run admitted through `transitionThreadExecution`.
 * - `legacy`: a signal run recorded by `setSignalRun`, or by a writer that
 *   does not know executions. It is never idle.
 * @experimental
 */
export type ThreadExecutionCurrent =
  | { kind: 'idle' }
  | { kind: 'managed'; execution: ThreadExecution }
  | { kind: 'legacy'; runId: string };

/**
 * `thread-not-found` when the thread does not exist, `resource-mismatch` when
 * it belongs to another resource, which is not disclosed.
 * @experimental
 */
export type ThreadExecutionLookup =
  | { status: 'found'; current: ThreadExecutionCurrent }
  | { status: 'thread-not-found' }
  | { status: 'resource-mismatch' };

/**
 * `applied` with `changed: false` when the thread already had `next`, as when
 * a transition whose response was lost is sent again. This does not prove
 * the caller made the change: any late close also finds an idle thread. Nor
 * does it prove the caller's `consumedIds` were settled: nothing is written,
 * so they were settled only if the earlier attempt committed.
 * @experimental
 */
export type ThreadExecutionTransitionResult =
  | { status: 'applied'; current: ThreadExecution | null; changed: boolean }
  | { status: 'conflict'; current: ThreadExecutionCurrent }
  | { status: 'thread-not-found' }
  | { status: 'resource-mismatch' };

/** @experimental */
export interface ThreadExecutionTransitionInput {
  threadId: string;
  resourceId: string;
  /** The execution the caller saw, or null for an idle thread. Compared in full. */
  expected: ThreadExecution | null;
  /** The execution to record, or null to close the thread's signal run. */
  next: ThreadExecution | null;
  /**
   * Ids of taken rows the closed or replaced run consumed. Used only when the
   * transition closes or replaces a run.
   */
  consumedIds?: string[];
}

const STATES = new Set<string>(['active', 'parked']);

function isThreadExecution(value: unknown): value is ThreadExecution {
  if (!value || typeof value !== 'object') return false;
  const { runId, agentId, generation, ownerId, state } = value as Record<string, unknown>;
  return (
    typeof runId === 'string' &&
    runId.length > 0 &&
    typeof agentId === 'string' &&
    agentId.length > 0 &&
    typeof ownerId === 'string' &&
    ownerId.length > 0 &&
    typeof generation === 'number' &&
    Number.isSafeInteger(generation) &&
    generation >= 0 &&
    typeof state === 'string' &&
    STATES.has(state)
  );
}

/** Whether `a` and `b` are the same execution, every field compared. */
export function sameThreadExecution(a: ThreadExecution | null, b: ThreadExecution | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.runId === b.runId &&
    a.agentId === b.agentId &&
    a.generation === b.generation &&
    a.ownerId === b.ownerId &&
    a.state === b.state
  );
}

/** Only the fields of an execution, so a caller's extra keys are never stored or returned. */
export function copyThreadExecution({ runId, agentId, generation, ownerId, state }: ThreadExecution): ThreadExecution {
  return { runId, agentId, generation, ownerId, state };
}

/** The stored form: always the same keys in the same order. */
export function serializeThreadExecution(execution: ThreadExecution): string {
  return JSON.stringify(copyThreadExecution(execution));
}

/**
 * The thread's state from its signal run and stored execution (a {@link ThreadExecution}, or its
 * serialized form). An execution that does not parse, or whose run is not the signal run, was left
 * behind by a writer that does not know executions, so the run is `legacy`.
 */
export function threadExecutionFromRow(signalRunId: unknown, stored: unknown): ThreadExecutionCurrent {
  if (typeof signalRunId !== 'string') return { kind: 'idle' };
  let execution = stored;
  if (typeof stored === 'string') {
    try {
      execution = JSON.parse(stored);
    } catch {
      execution = null;
    }
  }
  if (!isThreadExecution(execution) || execution.runId !== signalRunId) return { kind: 'legacy', runId: signalRunId };
  return { kind: 'managed', execution: copyThreadExecution(execution) };
}

export function assertThreadExecutionTransition({
  threadId,
  resourceId,
  expected,
  next,
  consumedIds,
}: ThreadExecutionTransitionInput): void {
  if (!threadId) throw new Error('Thread ID is required');
  if (!resourceId) throw new Error('Resource ID is required');
  if (expected !== null && !isThreadExecution(expected)) throw new Error('Invalid thread execution in expected');
  if (next !== null && !isThreadExecution(next)) throw new Error('Invalid thread execution in next');
  if (consumedIds !== undefined && !Array.isArray(consumedIds)) throw new Error('consumedIds must be an array');
}

/** Checks the `execution` argument of `claimPendingSignals`. */
export function assertClaimExecution(runId: string, execution: ThreadExecution | undefined): void {
  if (execution === undefined) return;
  if (!isThreadExecution(execution)) throw new Error('Invalid thread execution in execution');
  if (execution.runId !== runId) throw new Error('execution.runId must equal runId');
}

/**
 * What a transition from `current` writes, or the answer when it writes nothing. `settle`: delete
 * the consumed taken rows and return the other taken rows to pending. `release`: move queued rows
 * to pending.
 */
export function planThreadExecutionTransition(
  current: ThreadExecutionCurrent,
  { expected, next }: Pick<ThreadExecutionTransitionInput, 'expected' | 'next'>,
):
  | { write: false; result: ThreadExecutionTransitionResult }
  | { write: true; settle: boolean; release: boolean; result: ThreadExecutionTransitionResult } {
  if (current.kind === 'legacy') return { write: false, result: { status: 'conflict', current } };
  const currentExecution = current.kind === 'managed' ? current.execution : null;
  // Already there: a repeated transition must not settle or promote rows again.
  if (sameThreadExecution(currentExecution, next)) {
    return { write: false, result: { status: 'applied', current: currentExecution, changed: false } };
  }
  if (!sameThreadExecution(currentExecution, expected)) {
    return { write: false, result: { status: 'conflict', current } };
  }
  return {
    write: true,
    settle: !!expected && (!next || next.runId !== expected.runId),
    release: (expected?.runId ?? null) !== (next?.runId ?? null),
    result: { status: 'applied', current: next && copyThreadExecution(next), changed: true },
  };
}
