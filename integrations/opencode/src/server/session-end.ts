import type { Register, Runtime } from './contracts.js';
import { existingMemo, forgetMemo, readFlags } from './turn-state.js';

/** Handles `session.execution.interrupted` and `session.deleted`. */
export const register: Register = async (ctx, runtime) => {
  const removeInterrupted = runtime.events.on('session.execution.interrupted', 'session-end.interrupted', event =>
    interruptSession(runtime, event.data.sessionID),
  );
  const removeDeleted = runtime.events.on('session.deleted', 'session-end.deleted', event =>
    removeSession(runtime, event.data.sessionID, ctx.storage),
  );
  return () => {
    removeInterrupted();
    removeDeleted();
  };
};

// Never takes the session mutex: the call to stop holds it. Also stops an attach, which runs
// before the session is managed. Sessions without a memo have nothing to stop.
function interruptSession(runtime: Runtime, sessionID: string): void {
  const memo = existingMemo(runtime, sessionID);
  if (memo === undefined) return;
  memo.interrupted = true;
  const state = memo.state;
  state.abort.abort();
  state.abort = new AbortController();
}

// A session with neither a memo nor flags was never seen, which covers the model path's helpers.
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
