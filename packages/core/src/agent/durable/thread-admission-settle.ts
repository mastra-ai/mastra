import type { Mastra } from '../../mastra';
import type { ExecutionFence } from './execution-fence';
import { closeStoredSignalRun } from './stored-signal-drain';
import { threadExecutionOf } from './thread-admission';
import type { DurableAgenticWorkflowInput } from './types';

/**
 * Executions of admitted runs this process settles itself: starts and recoveries on the default
 * engine, and evented runs whose workers are this process. Their thread is given back when the
 * engine reports how the segment ended, not from inside the workflow, so a step that runs again or
 * a finish step that has not saved the run's result yet cannot hand the thread to the next run.
 */
const admittedRuns = new WeakMap<ExecutionFence, DurableAgenticWorkflowInput>();

export function trackAdmittedRun(fence: ExecutionFence, input: DurableAgenticWorkflowInput): void {
  if (input.threadAdmission) admittedRuns.set(fence, input);
}

/**
 * Close the thread of an admitted run whose segment ended: on a finished outcome, with the consumed
 * signals of the state it ended with, or on a start that never dispatched, with none. A suspended
 * segment keeps the thread, and an outcome the engine did not report (a start that threw after
 * dispatch) is left for the next admission to reconcile. Exact to this execution: a stale close
 * changes nothing.
 */
export async function closeAdmittedThreadOnSettle(
  mastra: Mastra | undefined,
  fence: ExecutionFence,
  outcome: { status?: string; state?: unknown; ran?: boolean },
  finished: boolean,
): Promise<void> {
  const input = admittedRuns.get(fence);
  if (!input) return;
  const undispatched = outcome.ran === false;
  if (!finished && !undispatched) return;
  admittedRuns.delete(fence);
  const closing = closeStoredSignalRun({
    mastra,
    runId: fence.runId,
    // Nothing ran, so nothing was consumed: every row the run was named for goes back to pending.
    input: undispatched ? { ...input, signalsStored: false } : input,
    state: undispatched ? undefined : outcome.state,
    execution: threadExecutionOf(fence),
  });
  if (closing) await closing;
}
