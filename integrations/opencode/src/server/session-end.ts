import type { Register, Runtime } from './contracts.js';
import { existingMemo, forgetMemo, readFlags } from './turn-state.js';

/**
 * Handles `session.execution.interrupted` and `session.deleted`. Each location registers under the
 * same keys, so only the newest location's handlers run (see `RuntimeEvents.on`).
 */
export const register: Register = async (ctx, runtime) => {
  const removeInterrupted = runtime.events.on('session.execution.interrupted', 'session-end.interrupted', (event) =>
    interruptSession(runtime, event.data.sessionID),
  );
  const removeDeleted = runtime.events.on('session.deleted', 'session-end.deleted', (event) =>
    removeSession(runtime, event.data.sessionID, ctx.storage),
  );
  return () => {
    removeInterrupted();
    removeDeleted();
  };
};

/**
 * Stops a blocking Observer or Reflector call of an interrupted execution, and a backlog attach,
 * which runs while the session is still unmanaged. The `context` hook gets no abort signal
 * (src/host/context-request.ts), so the session's own controller is aborted and replaced, and the
 * next call starts with a live one. Never takes the session mutex: the call to stop holds it.
 * Sessions the driver never ran have no work to stop, and creating state for them would keep it
 * for every interrupted subagent.
 */
function interruptSession(runtime: Runtime, sessionID: string): void {
  const memo = existingMemo(runtime, sessionID);
  if (memo === undefined) return;
  // The next call needs to know the reply in progress did not complete.
  memo.interrupted = true;
  const state = memo.state;
  state.abort.abort();
  state.abort = new AbortController();
}

/**
 * Removes everything the plugin holds for a deleted session: observations, mirrored units, stored
 * flags and in-process state. A session with neither a memo nor stored flags was never seen by the
 * driver, which covers the helper sessions the model path deletes along with their parent.
 */
async function removeSession(
  runtime: Runtime,
  sessionID: string,
  storage: Parameters<typeof readFlags>[0],
): Promise<void> {
  const memo = existingMemo(runtime, sessionID);
  forgetMemo(runtime, sessionID);
  if (memo === undefined && (await readFlags(runtime.ctxFor(sessionID)?.storage ?? storage, sessionID)) === undefined) {
    return;
  }
  await runtime.clearSession(sessionID);
}
