import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import { HANDLER_TIMEOUT_MS } from './events.js';
import { standsBehind } from './fork.js';
import { forkOrigin, isHostRowId, reportStatus, sessionRows } from './history.js';
import { warn } from './log.js';
import { compareMessageIds, resourceIdOf } from './mirror.js';
import type { Runtime, SessionState } from './runtime.js';
import { isPluginCheckpoint, unobservedTail } from './turn-engine.js';
import { existingMemo, noteRevert } from './turn-state.js';

export const REVERT_ACTIVITY = 'Conversation reverted. Memory still holds observations of the undone messages.';

/** A third of the event hub's handler timeout, leaving the rest for the removal itself. */
const BUFFERING_WAIT_MS = HANDLER_TIMEOUT_MS / 3;

/**
 * `unit`: the first stored unit at or after the boundary; `null` when there is none; undefined
 * when the boundary row could not be read, and the commit falls back to id order.
 */
interface Staged {
  messageID: string;
  unit: string | null | undefined;
}

function stagedBoundaries(runtime: Runtime): Map<string, Staged> {
  return runtime.shared('mastra-om.revert.staged', () => new Map<string, Staged>());
}

/**
 * Resolves the boundary while its rows still exist: a commit deletes every row from the boundary's
 * `seq` on, and they are gone by `committed` (core/src/session/revert.ts). Row order, because id
 * order misses queued prompts and caller-supplied ids. Never throws.
 */
export async function stageRevert(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  messageID: string,
): Promise<void> {
  const staged = stagedBoundaries(runtime);
  try {
    const rows = await sessionRows(runtime.ctxFor(sessionID) ?? ctx, sessionID);
    const start = rows.findIndex(row => row.id === messageID);
    if (start === -1) {
      staged.set(sessionID, { messageID, unit: undefined });
      return;
    }
    const after = rows.slice(start).map(row => row.id);
    const { messages } = await runtime.engine(sessionID).getStorage().listMessagesById({ messageIds: after });
    const stored = new Set(messages.filter(message => message.threadId === sessionID).map(message => message.id));
    staged.set(sessionID, { messageID, unit: after.find(id => stored.has(id)) ?? null });
  } catch (error) {
    staged.set(sessionID, { messageID, unit: undefined });
    warn(`Resolving the revert boundary of session ${sessionID} failed`, error);
  }
}

export function clearStagedRevert(runtime: Runtime, sessionID: string): void {
  stagedBoundaries(runtime).delete(sessionID);
}

/**
 * Removes only units whose rows are gone: the commit event is not ordered with hooks, so the
 * driver may already have stored the next prompt (`prompt` in core/src/session/session.ts). A fork's stand-ins go
 * only with their checkpoint row, and then the revert note is set. Never throws.
 */
export async function commitRevert(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  to: string,
  { bufferingWaitMs = BUFFERING_WAIT_MS }: { bufferingWaitMs?: number } = {},
): Promise<void> {
  const staged = stagedBoundaries(runtime).get(sessionID);
  stagedBoundaries(runtime).delete(sessionID);
  const target = staged?.messageID === to ? staged.unit : undefined;
  if (target === null) return;
  const state = runtime.session(sessionID);
  try {
    await state.mutex.run(async () => {
      const om = runtime.engine(sessionID);
      const host = runtime.ctxFor(sessionID) ?? ctx;
      const rows = await sessionRows(host, sessionID);
      const standIns = await orphanedStandIns(host, om, sessionID, rows);
      const candidates = await unitsFrom(om, sessionID, standIns[0]?.id ?? target ?? to);
      if (candidates.length === 0) return;
      const live = new Set(rows.map(row => row.id));
      const orphaned = new Set(standIns.map(message => message.id));
      const gone = (message: MastraDBMessage) =>
        !live.has(message.id) && (isHostRowId(message.id) || orphaned.has(message.id));
      const removed = candidates.filter(gone);
      if (removed.length === 0) return;
      await runtime.mirror.removeFrom(sessionID, candidates[0]!.id);
      const survivors = candidates.filter(message => !gone(message));
      // The mirror removes a range; units in it that stay go back as stored, markers included.
      if (survivors.length > 0) await om.persistMessages(survivors, sessionID, resourceIdOf(sessionID));

      const removedIds = new Set(removed.map(message => message.id));
      resetCarry(runtime, sessionID, state, removedIds);
      const boundary = Math.min(...removed.map(message => new Date(message.createdAt).getTime()));
      if (standIns.length > 0 || (await undoneWorkObserved(om, sessionID, boundary, removedIds, bufferingWaitMs))) {
        const at = Date.now();
        await noteRevert(runtime, sessionID, host.storage, at);
        runtime.status.activity(sessionID, { at, kind: 'revert', text: REVERT_ACTIVITY });
      }
      const record = await om.getRecord(sessionID, resourceIdOf(sessionID));
      const tail = await unobservedTail(om, sessionID, record?.lastObservedAt, new Set());
      await reportStatus(
        runtime,
        om,
        sessionID,
        tail.filter(message => !isPluginCheckpoint(message)),
      );
    });
  } catch (error) {
    warn(`Applying the revert of session ${sessionID} to its memory failed`, error);
  }
}

// A checkpoint row missing from the rows was deleted unless a newer compaction (listed first)
// hides it; fork copies compare by parent `seq` (`compareMessageIds`).
async function orphanedStandIns(
  ctx: Plugin.Context,
  om: ObservationalMemory,
  sessionID: string,
  rows: Awaited<ReturnType<typeof sessionRows>>,
): Promise<MastraDBMessage[]> {
  if (forkOrigin(await ctx.session.get({ sessionID })) === undefined) return [];
  const live = new Set(rows.map(row => row.id));
  const latest = rows.find(row => row.type === 'compaction');
  const deleted = (id: string) => !live.has(id) && (latest === undefined || compareMessageIds(latest.id, id) < 0);
  const { messages } = await om.getStorage().listMessages({
    threadId: sessionID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  return messages.filter(message => {
    const behind = standsBehind(message);
    return behind !== undefined && deleted(behind);
  });
}

// When `start` is not a stored unit, the first unit whose row id sorts after it begins the range,
// as `Mirror.removeFrom` does; stand-ins never begin it.
async function unitsFrom(om: ObservationalMemory, sessionID: string, start: string): Promise<MastraDBMessage[]> {
  const storage = om.getStorage();
  const found = (await storage.listMessagesById({ messageIds: [start] })).messages.find(
    message => message.threadId === sessionID,
  );
  const exact = found !== undefined;
  const from = found === undefined ? undefined : new Date(found.createdAt);
  const { messages } = await storage.listMessages({
    threadId: sessionID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
    ...(from === undefined ? {} : { filter: { dateRange: { start: from } } }),
  });
  const ordered = [...messages].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || compareMessageIds(a.id, b.id),
  );
  const at = exact
    ? ordered.findIndex(message => message.id === start)
    : ordered.findIndex(message => isHostRowId(message.id) && compareMessageIds(message.id, start) > 0);
  return at === -1 ? [] : ordered.slice(at);
}

// The last user id stays even when its unit was removed: an unset id would make the driver guess
// as after a restart and treat units the model already read as unread.
function resetCarry(runtime: Runtime, sessionID: string, state: SessionState, removed: ReadonlySet<string>): void {
  for (const id of removed) state.drainedPartKeys.delete(id);
  if (state.floorRetained !== undefined) {
    state.floorRetained = { ...state.floorRetained, ids: state.floorRetained.ids.filter(id => !removed.has(id)) };
  }
  if (state.lastUserId === undefined || !removed.has(state.lastUserId)) return;
  const memo = existingMemo(runtime, sessionID);
  if (memo !== undefined) delete memo.snapshot;
}

// The engine cannot rewind or drop one chunk, so observations of undone work stay and the note
// tells the model. Buffering still running after the wait may be writing such a chunk.
async function undoneWorkObserved(
  om: ObservationalMemory,
  sessionID: string,
  boundary: number,
  removed: ReadonlySet<string>,
  waitMs: number,
): Promise<boolean> {
  const resourceId = resourceIdOf(sessionID);
  await om.waitForBuffering(sessionID, resourceId, waitMs);
  const record = await om.getRecord(sessionID, resourceId);
  if (record === null) return false;
  if (record.isBufferingObservation) return true;
  const cursor = record.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt).getTime();
  const chunkIds = [
    ...(record.bufferedObservationChunks ?? []).flatMap(chunk => chunk.messageIds ?? []),
    ...(record.bufferedMessageIds ?? []),
  ];
  return (cursor !== undefined && cursor >= boundary) || chunkIds.some(id => removed.has(id));
}
