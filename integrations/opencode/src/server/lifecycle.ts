import type { SessionIdle } from '@opencode/plugin/promise/session';
import { copyFork } from './fork.js';
import { mirrorRows, rowsAfterLastUser, sessionRows } from './history.js';
import { warn } from './log.js';
import type { Project } from './project.js';
import { clearStagedRevert, commitRevert, stageRevert } from './revert.js';
import type { Cleanup, Runtime } from './runtime.js';
import { existingMemo, forgetMemo, isManaged, readConfig } from './turn-state.js';

export async function register(project: Project, runtime: Runtime): Promise<Cleanup> {
  const { ctx } = project;
  const idle = await ctx.session.hook('experimental.idle', event => onIdle(project, runtime, event));
  const fork = await ctx.session.hook('fork', ({ sessionID }) => copyFork(runtime, project, sessionID));
  const removers = [
    runtime.events.on('session.revert.staged', 'lifecycle.revert.staged', event =>
      stageRevert(runtime, ctx, event.data.sessionID, event.data.revert.messageID),
    ),
    runtime.events.on('session.revert.cleared', 'lifecycle.revert.cleared', event =>
      clearStagedRevert(runtime, event.data.sessionID),
    ),
    runtime.events.on('session.revert.committed', 'lifecycle.revert.committed', event =>
      commitRevert(runtime, ctx, event.data.sessionID, event.data.to),
    ),
  ];
  return async () => {
    for (const remove of removers) remove();
    await idle.dispose();
    await fork.dispose();
  };
}

export async function registerSessionEnd({ ctx }: Project, runtime: Runtime): Promise<Cleanup> {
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
}

/**
 * Mirrors the rows no `context` call saw, mainly the final reply. The runner awaits this hook,
 * so it skips the mutex. Idle buffering is off in the preset. Never throws.
 */
async function onIdle(project: Project, runtime: Runtime, event: SessionIdle): Promise<void> {
  try {
    // A clear or a deletion during the reads aborts this controller.
    const signal = runtime.session(event.sessionID).abort.signal;
    if (!(await isManaged(runtime, project, event.sessionID))) return;
    const rows = rowsAfterLastUser(await sessionRows(project.ctx, event.sessionID));
    if (rows.length > 0 && !signal.aborted) await mirrorRows(runtime, event.sessionID, rows);
  } catch (error) {
    warn(`Mirroring the end of the turn for session ${event.sessionID} failed`, error);
  }
}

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

// A session with neither a memo nor a stored config was never seen, which covers the model path's
// helpers. A disabled project's session stores only its project key, which goes too.
async function removeSession(
  runtime: Runtime,
  sessionID: string,
  storage: Parameters<typeof readConfig>[0],
): Promise<void> {
  const memo = existingMemo(runtime, sessionID);
  forgetMemo(runtime, sessionID);
  clearStagedRevert(runtime, sessionID);
  try {
    const stored = await readConfig(runtime.projectFor(sessionID)?.ctx.storage ?? storage, sessionID);
    if (memo === undefined && Object.keys(stored).length === 0) return;
    await runtime.clearSession(sessionID);
  } finally {
    // Last: work the clear waited for can still write status.
    runtime.status.reset(sessionID);
  }
}
