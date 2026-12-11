import type { Plugin } from '@opencode/plugin';
import { sessionRows } from '../host/history.js';
import type { MastraDBMessage, Runtime } from './contracts.js';
import { reportProgress } from './history.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { unobservedTail } from './turn-engine.js';
import { existingMemo } from './turn-state.js';

/** SWAP for `noteRevert` from src/server/turn-state.ts once the turn driver exports it. */
const noteRevert = async (_runtime: Runtime, _sessionID: string, _storage: Plugin.Context['storage'], _at: number) => {};

/** The activity entry of a revert that leaves observations of undone work in memory. */
export const REVERT_ACTIVITY = 'The conversation was reverted; observations of the undone part stay in memory.';

/**
 * A staged revert's boundary resolved to the first stored unit at or after it, `null` when no
 * stored unit is at or after it, or undefined when the boundary row is not among the rows the
 * plugin can read, in which case the mirror falls back to id order.
 */
interface Staged {
  messageID: string;
  unit: string | null | undefined;
}

/** Staged boundaries by session, shared by every location. */
function stagedBoundaries(runtime: Runtime): Map<string, Staged> {
  return runtime.shared('mastra-om.revert.staged', () => new Map<string, Staged>());
}

/** The stored units of a session, oldest first, as fresh copies. */
async function storedUnits(runtime: Runtime, sessionID: string): Promise<MastraDBMessage[]> {
  const { messages } = await runtime
    .engine(sessionID)
    .getStorage()
    .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
  return messages.map((message) => structuredClone(message));
}

/**
 * Resolves a staged revert while its rows still exist: the first row at or after the boundary, in
 * the host's own order, that is a stored unit. Row order is used because id order misses queued
 * prompts and caller-supplied ids (src/host/revert.ts). Never throws.
 */
export async function stageRevert(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  messageID: string,
): Promise<void> {
  const staged = stagedBoundaries(runtime);
  try {
    const stored = new Set((await storedUnits(runtime, sessionID)).map((message) => message.id));
    if (stored.size === 0) {
      staged.delete(sessionID);
      return;
    }
    const rows = await sessionRows(runtime.ctxFor(sessionID) ?? ctx, sessionID);
    const start = rows.findIndex((row) => row.id === messageID);
    const unit = start === -1 ? undefined : (rows.slice(start).find((row) => stored.has(row.id))?.id ?? null);
    staged.set(sessionID, { messageID, unit });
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
 * Applies a committed revert under the session mutex: removes the reverted units from the mirror
 * and resets what the turn driver carries between calls. When the record's cursor is at or past
 * the boundary, or a buffered chunk covers a removed unit, the observations keep describing the
 * undone work: there is no engine call that rewinds them or removes one chunk, and rewriting the
 * record is not atomic. The session then gets the revert note and a `revert` activity entry.
 * Never throws.
 */
export async function commitRevert(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  to: string,
): Promise<void> {
  const staged = stagedBoundaries(runtime).get(sessionID);
  stagedBoundaries(runtime).delete(sessionID);
  const target = staged?.messageID === to ? staged.unit : undefined;
  if (target === null) return;
  const state = runtime.session(sessionID);
  try {
    await state.mutex.run(async () => {
      const before = await storedUnits(runtime, sessionID);
      if (before.length === 0) return;
      const removed = new Set(await runtime.mirror.removeFrom(sessionID, target ?? to));
      if (removed.size === 0) return;
      const boundary = Math.min(
        ...before.filter((message) => removed.has(message.id)).map((message) => new Date(message.createdAt).getTime()),
      );

      // The removed units may hold the turn opener, drained parts or the retention floor. With no
      // last user id the next call numbers its step as after a restart.
      delete state.lastUserId;
      state.step = 0;
      state.drainedPartKeys.clear();
      delete state.floorRetained;
      const memo = existingMemo(runtime, sessionID);
      if (memo !== undefined) delete memo.snapshot;

      const om = runtime.engine(sessionID);
      const record = await om.getRecord(sessionID, resourceIdOf(sessionID));
      if (record === null) return;
      const cursor = record.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt).getTime();
      const chunkIds = [
        ...(record.bufferedObservationChunks ?? []).flatMap((chunk) => chunk.messageIds ?? []),
        ...(record.bufferedMessageIds ?? []),
      ];
      if ((cursor !== undefined && cursor >= boundary) || chunkIds.some((id) => removed.has(id))) {
        const at = Date.now();
        await noteRevert(runtime, sessionID, (runtime.ctxFor(sessionID) ?? ctx).storage, at);
        runtime.status.activity(sessionID, { at, kind: 'revert', text: REVERT_ACTIVITY });
      }
      const tail = await unobservedTail(om, sessionID, record.lastObservedAt, new Set());
      await reportProgress({ om, sessionID, writer: runtime.status.writer(sessionID), messages: tail, stepNumber: 0 });
    });
  } catch (error) {
    warn(`Applying the revert of session ${sessionID} to its memory failed`, error);
  }
}
