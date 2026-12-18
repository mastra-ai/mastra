/**
 * Run ids of turns the thread runtime is starting for queued or woken input, as opposed to a direct call. A
 * durable start reads it to decide whether it may take the thread from a parked run of its agent: a direct call
 * may, queued input only from a run that counts as ended for it. Set right before the start's `stream()` call and
 * cleared once it returns, so it never outlives the start.
 */
const queuedTurnRunIds = new Set<string>();

export async function startQueuedThreadTurn<T>(runId: string, start: () => Promise<T>): Promise<T> {
  queuedTurnRunIds.add(runId);
  try {
    return await start();
  } finally {
    queuedTurnRunIds.delete(runId);
  }
}

export function isQueuedThreadTurn(runId: string): boolean {
  return queuedTurnRunIds.has(runId);
}
