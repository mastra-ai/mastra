import type { Mastra } from '../../mastra';
import { DurableStepIds } from './constants';
import type { ExecutionFence } from './execution-fence';
import { closeStoredSignalRun } from './stored-signal-drain';
import { admittedThreadOf, parkThreadExecution, threadExecutionOf } from './thread-admission';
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

/** Waits between attempts of a close the run's end depends on. In-process engines have no broker to retry it. */
const CLOSE_RETRY_DELAYS_MS = [50, 250, 1_000];

/**
 * Settle the thread of an admitted run whose segment ended. A finished outcome closes it with the
 * consumed signals of the state it ended with; a start that never dispatched closes it with none.
 * A suspension the engine saved before returning parks it (`suspensionPersisted`); otherwise the
 * worker that saved the suspension parks it. An outcome the engine did not report (a start that
 * threw after dispatch) is left for the next admission to reconcile. Exact to this execution: a
 * stale close or park changes nothing.
 *
 * Resolves false only when a close the run's end depends on could not reach storage after its
 * retries: the caller then keeps the run's saved state, which is what reconciliation reads to tell
 * what the run consumed.
 */
export async function closeAdmittedThreadOnSettle(
  mastra: Mastra | undefined,
  fence: ExecutionFence,
  outcome: { status?: string; state?: unknown; ran?: boolean },
  finished: boolean,
  suspensionPersisted = true,
): Promise<boolean> {
  const input = admittedRuns.get(fence);
  if (!input) return true;
  const undispatched = outcome.ran === false;
  if (!finished && !undispatched) {
    if (outcome.status === 'suspended') {
      admittedRuns.delete(fence);
      if (suspensionPersisted) await parkAdmittedThread(mastra, fence, input);
      // The engine returned before the suspension was saved. The park is exact to this segment, so parking late
      // never touches a resume or a later turn that moved the thread on meanwhile.
      else {
        void whenSuspensionSaved(mastra, fence.runId)
          .then(async saved => {
            if (saved) await parkAdmittedThread(mastra, fence, input);
          })
          .catch(error =>
            mastra
              ?.getLogger?.()
              ?.warn?.('Could not park the thread of a suspended run', { runId: fence.runId, error }),
          );
      }
    }
    return true;
  }
  admittedRuns.delete(fence);
  return closeAdmittedThreadWithRetries({
    mastra,
    runId: fence.runId,
    // Nothing ran, so nothing was consumed: every row the run was named for goes back to pending.
    input: undispatched ? { ...input, signalsStored: false } : input,
    state: undispatched ? undefined : outcome.state,
    fence,
  });
}

/**
 * Close the thread of an admitted run whose end depends on it, retrying a close that could not reach storage.
 * Resolves false once the retries ran out: the caller keeps the run's saved state, which is what reconciliation
 * reads to tell what the run consumed. Taken separately from a lost execution of the run: a stale close changes
 * nothing and resolves true.
 */
export async function closeAdmittedThreadWithRetries({
  mastra,
  runId,
  input,
  state,
  fence,
  deadline,
}: {
  mastra: Mastra | undefined;
  runId: string;
  input: DurableAgenticWorkflowInput;
  state: unknown | (() => unknown);
  fence: Pick<ExecutionFence, 'runId' | 'agentId' | 'generation' | 'executionId'>;
  /** Set by the close of the run's total deadline. */
  deadline?: boolean;
}): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      const closing = closeStoredSignalRun({
        mastra,
        runId,
        input,
        state,
        execution: threadExecutionOf(fence),
        deadline,
        required: true,
      });
      if (closing) await closing;
      return true;
    } catch (error) {
      if (attempt >= CLOSE_RETRY_DELAYS_MS.length) {
        mastra
          ?.getLogger?.()
          ?.error?.('Could not give back the thread of an ended run; kept its state for reconciliation', {
            runId,
            error,
          });
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, CLOSE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

const SUSPENSION_SAVE_POLL_MS = [0, 25, 50, 100, 200, 400, 800, 1_600, 3_200];

/** Whether the run's loop is saved as suspended, waiting a bounded time while it still reads as running. */
async function whenSuspensionSaved(mastra: Mastra | undefined, runId: string): Promise<boolean> {
  const store = await mastra?.getStorage()?.getStore('workflows');
  if (!store) return false;
  for (const delay of SUSPENSION_SAVE_POLL_MS) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const status = await store
      .loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId })
      .catch(() => undefined);
    if (status === 'suspended') return true;
    if (status && status !== 'running' && status !== 'pending') return false;
  }
  return false;
}

/** Park the thread of an admitted run whose segment `fence` suspended. */
export async function parkAdmittedThread(
  mastra: Mastra | undefined,
  fence: Pick<ExecutionFence, 'runId' | 'agentId' | 'generation' | 'executionId'>,
  input: Parameters<typeof admittedThreadOf>[0]['input'],
  requestContext?: Parameters<typeof admittedThreadOf>[0]['requestContext'],
): Promise<void> {
  const execution = threadExecutionOf(fence);
  if (!execution) return;
  const logger = mastra?.getLogger?.();
  try {
    const thread = await admittedThreadOf({ mastra, runId: fence.runId, input, requestContext });
    if (thread) await parkThreadExecution({ ...thread, execution, logger });
  } catch (error) {
    logger?.warn?.('Could not park the thread of a suspended run', { runId: fence.runId, error });
  }
}
