/**
 * Run ids of turns the thread runtime is starting for queued or woken input, as opposed to a direct call. A
 * durable start reads it to decide whether it may take the thread from a parked run of its agent: a direct call
 * may, queued input only from a run that counts as ended for it. Set right before the start's `stream()` call and
 * cleared once it returns, so it never outlives the start.
 */
const queuedTurnRunIds = new Set<string>();
/**
 * The subset that wakes an idle thread for a signal whose route can be read again from storage. Such a start that
 * finds the thread held by a run gives the signal back to the router, which hands it to that run, instead of
 * waiting to run it as a turn of its own.
 */
const idleWakeRunIds = new Set<string>();

export async function startQueuedThreadTurn<T>(
  runId: string,
  start: () => Promise<T>,
  options?: { idleWake?: boolean },
): Promise<T> {
  queuedTurnRunIds.add(runId);
  if (options?.idleWake) idleWakeRunIds.add(runId);
  try {
    return await start();
  } finally {
    queuedTurnRunIds.delete(runId);
    idleWakeRunIds.delete(runId);
  }
}

export function isQueuedThreadTurn(runId: string): boolean {
  return queuedTurnRunIds.has(runId);
}

export function isIdleWakeTurn(runId: string): boolean {
  return idleWakeRunIds.has(runId);
}
