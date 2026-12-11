import type { Plugin } from '@opencode/plugin';
import { sessionRows } from '../host/history.js';
import { compareMessageIds } from '../host/message-ids.js';
import type { MastraDBMessage, ObservationalMemory, Runtime, SessionState } from './contracts.js';
import { reportStatus } from './history.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { isPluginCheckpoint, unobservedTail } from './turn-engine.js';
import { existingMemo, noteRevert } from './turn-state.js';

/** The activity entry of a revert that leaves observations of undone work in memory. */
export const REVERT_ACTIVITY = 'Conversation reverted. Memory still holds observations of the undone messages.';

/**
 * How long a commit waits for the session's background buffering before it reads the record, so a
 * chunk of undone work written meanwhile is seen. Well inside the 30 s an event handler has.
 */
const BUFFERING_WAIT_MS = 10_000;

/**
 * A staged revert's boundary resolved to the first stored unit at or after it, `null` when no
 * stored unit is at or after it, or undefined when the boundary row is not among the rows the
 * plugin can read, in which case the commit falls back to id order.
 */
interface Staged {
  messageID: string;
  unit: string | null | undefined;
}

/** Staged boundaries by session, shared by every location. */
function stagedBoundaries(runtime: Runtime): Map<string, Staged> {
  return runtime.shared('mastra-om.revert.staged', () => new Map<string, Staged>());
}

/**
 * Resolves a staged revert while its rows still exist: the first row at or after the boundary, in
 * the host's own order, that is a stored unit. Row order is used because id order misses queued
 * prompts and caller-supplied ids (src/host/revert.ts). Only the ids of those rows are looked up.
 * Never throws.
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
    const start = rows.findIndex((row) => row.id === messageID);
    if (start === -1) {
      staged.set(sessionID, { messageID, unit: undefined });
      return;
    }
    const after = rows.slice(start).map((row) => row.id);
    const { messages } = await runtime.engine(sessionID).getStorage().listMessagesById({ messageIds: after });
    const stored = new Set(messages.filter((message) => message.threadId === sessionID).map((message) => message.id));
    staged.set(sessionID, { messageID, unit: after.find((id) => stored.has(id)) ?? null });
  } catch (error) {
    // The commit then falls back to id order.
    staged.set(sessionID, { messageID, unit: undefined });
    warn(`Resolving the revert boundary of session ${sessionID} failed`, error);
  }
}

/** Forgets a staged revert that was undone. */
export function clearStagedRevert(runtime: Runtime, sessionID: string): void {
  stagedBoundaries(runtime).delete(sessionID);
}

/**
 * Applies a committed revert under the session mutex: removes the reverted units from the mirror,
 * resets what the turn driver carries when it points at a removed unit, and sets the revert note
 * when the observations already hold undone work. Never throws.
 *
 * Only units whose rows no longer exist are removed. The commit event is published right before
 * the next prompt is admitted and is not ordered with hooks (src/host/history.ts), so the driver
 * may already have stored that prompt, which sits after the boundary and must stay.
 *
 * `bufferingWaitMs` bounds the wait for background buffering; the default fits the 30 s an event
 * handler has.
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
      const candidates = await unitsFrom(om, sessionID, target ?? to);
      if (candidates.length === 0) return;
      const live = new Set((await sessionRows(runtime.ctxFor(sessionID) ?? ctx, sessionID)).map((row) => row.id));
      const removed = candidates.filter((message) => !live.has(message.id));
      if (removed.length === 0) return;
      await runtime.mirror.removeFrom(sessionID, candidates[0]!.id);
      const survivors = candidates.filter((message) => live.has(message.id));
      // The mirror removes a range; rows written after the boundary that still exist go back as
      // they were stored, markers included.
      if (survivors.length > 0) await om.persistMessages(survivors, sessionID, resourceIdOf(sessionID));

      const removedIds = new Set(removed.map((message) => message.id));
      resetCarry(runtime, sessionID, state, removedIds);
      const boundary = Math.min(...removed.map((message) => new Date(message.createdAt).getTime()));
      if (await undoneWorkObserved(om, sessionID, boundary, removedIds, bufferingWaitMs)) {
        const at = Date.now();
        await noteRevert(runtime, sessionID, (runtime.ctxFor(sessionID) ?? ctx).storage, at);
        runtime.status.activity(sessionID, { at, kind: 'revert', text: REVERT_ACTIVITY });
      }
      const record = await om.getRecord(sessionID, resourceIdOf(sessionID));
      const tail = await unobservedTail(om, sessionID, record?.lastObservedAt, new Set());
      await reportStatus(runtime, om, sessionID, tail.filter((message) => !isPluginCheckpoint(message)));
    });
  } catch (error) {
    warn(`Applying the revert of session ${sessionID} to its memory failed`, error);
  }
}

/**
 * The stored units from `start` on, in the mirror's order (`createdAt`, then id order). When
 * `start` is a stored unit only the units from its time on are read. Otherwise `start` is a row
 * that is not a unit, and the first unit whose id sorts after it begins the range, as
 * `Mirror.removeFrom` does.
 */
async function unitsFrom(om: ObservationalMemory, sessionID: string, start: string): Promise<MastraDBMessage[]> {
  const storage = om.getStorage();
  const found = (await storage.listMessagesById({ messageIds: [start] })).messages.find(
    (message) => message.threadId === sessionID,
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
    ? ordered.findIndex((message) => message.id === start)
    : ordered.findIndex((message) => compareMessageIds(message.id, start) > 0);
  return at === -1 ? [] : ordered.slice(at);
}

/**
 * Drops removed units from what the turn driver carries between calls: their drained parts and
 * their place in the retention floor. When the turn opener was removed, the retry snapshot goes
 * too. The last user id stays even then: the next prompt differs from it, so the driver starts a
 * new turn at step 0 with nothing carried, while an unset id would make it guess as after a
 * restart and treat units the model already read as unread.
 */
function resetCarry(runtime: Runtime, sessionID: string, state: SessionState, removed: ReadonlySet<string>): void {
  for (const id of removed) state.drainedPartKeys.delete(id);
  if (state.floorRetained !== undefined) {
    state.floorRetained = { ...state.floorRetained, ids: state.floorRetained.ids.filter((id) => !removed.has(id)) };
  }
  if (state.lastUserId === undefined || !removed.has(state.lastUserId)) return;
  const memo = existingMemo(runtime, sessionID);
  if (memo !== undefined) delete memo.snapshot;
}

/**
 * Whether the observations hold undone work: the record's cursor is at or past the boundary, a
 * buffered chunk covers a removed unit, or buffering is still running after the wait. Waits for
 * buffering first, so a chunk written meanwhile is seen; an Observer call often takes longer than
 * the wait, and the chunk it is writing may cover undone units, so a run still going counts as
 * undone work too. The engine has no rewind and no way to drop one chunk, and the record is never
 * rewritten, so such observations stay and the revert note tells the model.
 */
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
    ...(record.bufferedObservationChunks ?? []).flatMap((chunk) => chunk.messageIds ?? []),
    ...(record.bufferedMessageIds ?? []),
  ];
  return (cursor !== undefined && cursor >= boundary) || chunkIds.some((id) => removed.has(id));
}
