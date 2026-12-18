/**
 * Identifiers of thread admission the thread runtime reads too. Kept free of imports so the runtime can reach them
 * without depending on admission.
 */
import type { ThreadExecution } from '../../storage/domains/memory/base';

export const THREAD_ADMISSION_PARKED_ERROR_ID = 'AGENT_THREAD_ADMISSION_PARKED';
/** A wake for idle input found a live run holding the thread; the input goes to that run instead. */
export const THREAD_ADMISSION_BUSY_ERROR_ID = 'AGENT_THREAD_ADMISSION_BUSY';

/**
 * Whether a start of `agentId` failed because a run of the same agent holds the thread, so its input should be routed
 * to that run instead. A run of another agent keeps the start's own outcome.
 */
export function isThreadAdmissionConflict(error: unknown, agentId: string): boolean {
  const { id, details } = (error ?? {}) as { id?: unknown; details?: { heldByAgentId?: unknown } };
  return (
    (id === THREAD_ADMISSION_PARKED_ERROR_ID || id === THREAD_ADMISSION_BUSY_ERROR_ID) &&
    details?.heldByAgentId === agentId
  );
}

export const IDLE_TURN_RUN_ID_PREFIX = 'mastra:idle-turn:';

/** Whether `held` is a sender's short idle turn rather than a run. */
export function isIdleThreadTurn(held: ThreadExecution): boolean {
  return held.runId.startsWith(IDLE_TURN_RUN_ID_PREFIX);
}
