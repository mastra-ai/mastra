import type { Plugin } from '@opencode/plugin';
import type { DetachResult } from '../rpc.js';
import * as texts from '../texts.js';
import { rowsToHookMessages, sessionModel, sessionRows } from './history.js';
import type { SessionInfo } from './history.js';
import { messageOf } from './log.js';
import { resourceIdOf } from './mirror.js';
import type { Runtime } from './runtime.js';
import { compactionCeiling, modelLimit, SYSTEM_AND_TOOLS_TOKENS } from './settings.js';
import { isManaged, managedSessions, readFlags, writeFlags } from './turn-state.js';

// `/memory detach` hands a session back to OpenCode. When OpenCode alone can send the raw history,
// a flag does it; otherwise a compaction whose summary the compaction hook writes from the
// observations (src/server/compaction.ts). Only the flag path and that hook write `detached`.

/** OpenCode's request ran about 27% above the rows' own count (detach spike). */
const ROWS_SKEW = 1.3;
/** Of OpenCode's compaction ceiling, for the estimate's error. */
const FIT_SHARE = 0.8;
/** The compaction runs the Observer catch-up, whose calls each have a 10 minute deadline. */
const COMPACTION_WAIT_MS = 15 * 60_000;

/** An unknown window takes the summary path: only a summary is sure to fit. */
export function detachMode(estimate: number, ceiling: number, compacted: boolean): 'flag' | 'summary' {
  return !compacted && Number.isFinite(ceiling) && estimate <= ceiling * FIT_SHARE ? 'flag' : 'summary';
}

/** Sessions whose detach compaction runs; the compaction hook writes the summary for them. */
export function detaching(runtime: Pick<Runtime, 'shared'>): Set<string> {
  return runtime.shared('mastra-om.detaching', () => new Set<string>());
}

/** Call inside the session mutex. A new `managed` object makes the driver decide again from the flags. */
export async function markDetached(
  runtime: Runtime,
  storage: Parameters<typeof readFlags>[0],
  sessionID: string,
): Promise<void> {
  const stored = await readFlags(storage, sessionID);
  await writeFlags(storage, sessionID, { ...stored, managed: false, reason: 'detached' });
  runtime.session(sessionID).managed = { value: false, reason: 'detached' };
  runtime.status.set(sessionID, { managed: false, reason: 'detached' });
}

/** One session at a time; a session that fails stays managed. Plugin storage is server-wide, so `all` spans projects. */
export async function detachSessions(
  runtime: Runtime,
  ctx: Plugin.Context,
  input: { scope: 'session' | 'all'; sessionID?: string },
): Promise<DetachResult> {
  if (!runtime.options.enabled) throw new Error(`unavailable: ${texts.ATTACH_REFUSALS.disabled}`);
  const result: DetachResult = { flagged: 0, summarized: 0, failed: [] };
  if (input.scope === 'session') {
    const sessionID = input.sessionID;
    if (sessionID === undefined) throw new Error(`unavailable: ${texts.OPEN_SESSION_FIRST}`);
    if (!(await isManaged(runtime, ctx, sessionID))) throw new Error(`unavailable: ${texts.DETACH_NOT_MANAGED}`);
    await detachInto(result, runtime, ctx, sessionID, await ctx.session.get({ sessionID }));
    return result;
  }
  for (const sessionID of await managedSessions(ctx.storage)) {
    // Deleted while no location ran the plugin; its flags stay, harmless.
    const session = await ctx.session.get({ sessionID }).catch(() => undefined);
    if (session === undefined || !(await isManaged(runtime, ctx, sessionID))) continue;
    await detachInto(result, runtime, ctx, sessionID, session);
  }
  return result;
}

async function detachInto(
  result: DetachResult,
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  session: SessionInfo,
): Promise<void> {
  try {
    const mode = await detachSession(runtime, ctx, sessionID, session);
    result[mode === 'flag' ? 'flagged' : 'summarized'] += 1;
  } catch (error) {
    const title = (session as { title?: string }).title;
    result.failed.push({ sessionID, title: title || sessionID, reason: messageOf(error) });
  }
}

async function detachSession(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  session: SessionInfo,
): Promise<'flag' | 'summary'> {
  const state = runtime.session(sessionID);
  const rows = await sessionRows(ctx, sessionID);
  // Session info carries a model only after a switch; otherwise the newest reply's.
  const reply = rows.findLast(row => row.type === 'assistant');
  const model = sessionModel(session) ?? (reply?.type === 'assistant' ? reply.model : undefined);
  // The serving location's catalog. Known limit: a session no live location served in this process
  // is measured with the caller's, so its own project's model limits do not apply.
  const served = state.ctx !== undefined && runtime.ctxFor(sessionID) === state.ctx ? state.ctx : ctx;
  const ceiling =
    model === undefined ? Number.POSITIVE_INFINITY : compactionCeiling(await modelLimit(runtime, served, model));
  const counter = runtime.engine(sessionID).getTokenCounter();
  const fixed =
    state.lastRequest === undefined ? SYSTEM_AND_TOOLS_TOKENS : counter.countString(JSON.stringify(state.lastRequest));
  const estimate = fixed + ROWS_SKEW * counter.countString(JSON.stringify(rowsToHookMessages(rows)));
  // Any checkpoint over observed history: a plugin one points at observations, and OpenCode's own
  // summary of one never saw them.
  const record = await runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
  const compacted = rows[0]?.type === 'compaction' && Boolean(record?.activeObservations);
  if (detachMode(estimate, ceiling, compacted) === 'flag') {
    await state.mutex.run(() => markDetached(runtime, ctx.storage, sessionID));
    return 'flag';
  }
  await compactForDetach(runtime, ctx, sessionID);
  return 'summary';
}

// A manual compaction steers in before the next model call, a running turn's included.
async function compactForDetach(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<void> {
  const claims = detaching(runtime);
  if (claims.has(sessionID)) throw new Error(texts.DETACH_RUNNING);
  claims.add(sessionID);
  let settle!: (failure: string | undefined) => void;
  const ended = new Promise<string | undefined>(resolve => (settle = resolve));
  const key = `detach.${sessionID}`;
  const ours = (data: { sessionID: string; reason: string }) =>
    data.sessionID === sessionID && data.reason === 'manual';
  const removers = [
    runtime.events.on('session.compaction.ended', key, event => {
      if (ours(event.data)) settle(undefined);
    }),
    runtime.events.on('session.compaction.failed', key, event => {
      if (!ours(event.data)) return;
      settle(
        event.data.error.type === 'compaction.unavailable'
          ? texts.DETACH_FAILURES.nothingNew
          : event.data.error.message,
      );
    }),
  ];
  const timer = setTimeout(() => settle(texts.DETACH_FAILURES.timedOut), COMPACTION_WAIT_MS);
  try {
    await ctx.session.compact({ sessionID });
    const failure = await ended;
    // Only the hook writes the flag on this path, also when it finished after a failure or the wait.
    // Known limit: a compaction interrupted after the hook supplied the summary leaves the session
    // detached without that summary; `/memory attach` and a new detach recover it.
    if ((await readFlags(ctx.storage, sessionID))?.reason === 'detached') return;
    // Else a held background summary, a location without the plugin, or a failed catch-up.
    throw new Error(failure ?? texts.DETACH_FAILURES.notSupplied);
  } finally {
    clearTimeout(timer);
    for (const remove of removers) remove();
    claims.delete(sessionID);
  }
}
