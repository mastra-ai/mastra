import type { Plugin } from '@opencode/plugin';
import { rowsAfterLastUser, sessionRows } from '../host/history.js';
import type { IdleEvent } from '../host/session-hooks.js';
import type { Register, Runtime } from './contracts.js';
import { copyFork } from './fork.js';
import { isManaged, mirrorRows } from './history.js';
import { warn } from './log.js';
import { clearStagedRevert, commitRevert, stageRevert } from './revert.js';

export { attachBacklog } from './attach.js';

export const register: Register = async (ctx, runtime) => {
  const idle = await ctx.session.hook('experimental.idle', event => onIdle(ctx, runtime, event));
  const fork = await ctx.session.hook('fork', ({ sessionID }) => copyFork(runtime, ctx, sessionID));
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
};

/**
 * Mirrors the rows no `context` call saw, mainly the final reply. The runner awaits this hook,
 * so it skips the mutex. Idle buffering is off in the preset. Never throws.
 */
async function onIdle(ctx: Plugin.Context, runtime: Runtime, event: IdleEvent): Promise<void> {
  try {
    if (!(await isManaged(runtime, ctx, event.sessionID))) return;
    const rows = rowsAfterLastUser(await sessionRows(ctx, event.sessionID));
    if (rows.length > 0) await mirrorRows(runtime, event.sessionID, rows);
  } catch (error) {
    warn(`Mirroring the end of the turn for session ${event.sessionID} failed`, error);
  }
}
