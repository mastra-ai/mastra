import { randomUUID } from 'node:crypto';
import type { ObservationalMemoryRecord } from '@mastra/core/storage';
import type { Plugin } from '@opencode/plugin';
import { copiedByFork, forkCopy, forkOrigin, sessionRows } from '../host/history.js';
import type { SessionRow } from '../host/history.js';
import type { MastraDBMessage, Runtime } from './contracts.js';
import { isManaged, messageOf } from './history.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { readFlags, writeFlags } from './turn-state.js';

/** The activity text when the fork starts with the parent's memory. */
export const FORK_COPIED = 'Memory was copied from the session this fork came from.';

/** Why a fork starts without the parent's memory, or undefined when the copy can be made. */
type Refusal = string;

/**
 * Gives a fork of a managed session a copy of the parent's memory: the stored units under the
 * fork's row ids, the OM record with its message ids remapped, the thread's OM metadata and the
 * session's flags. Engines have no clone that takes a caller's id map, so the copy is built from
 * the storage methods `Memory.cloneThread` uses (packages/memory/src/index.ts).
 *
 * When a faithful copy cannot be made, the fork gets no memory state and the turn driver decides
 * on its first call, as for any new session: a short fork is managed, a long one is a backlog.
 * The fork's status says which case applied. Never throws.
 */
export async function copyFork(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    if (!runtime.options.enabled) return;
    const origin = forkOrigin(await ctx.session.get({ sessionID }));
    if (origin === undefined || !(await isManaged(runtime, ctx, origin.parentID))) return;
    const state = runtime.session(sessionID);
    state.ctx = ctx;
    const refusal = await state.mutex.run(() => copy(runtime, ctx, sessionID, origin));
    const at = Date.now();
    runtime.status.activity(sessionID, {
      at,
      kind: 'revert',
      text: refusal === undefined ? FORK_COPIED : `Memory was not copied to this fork because ${refusal}.`,
    });
  } catch (error) {
    warn(`Copying memory to fork ${sessionID} failed; the fork starts without it`, error);
    runtime.status.activity(sessionID, {
      at: Date.now(),
      kind: 'revert',
      text: `Memory was not copied to this fork because copying failed: ${messageOf(error)}.`,
    });
  }
}

/** Builds and stores the copy; returns why it was not made, or undefined once stored. */
async function copy(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  origin: NonNullable<ReturnType<typeof forkOrigin>>,
): Promise<Refusal | undefined> {
  const parentID = origin.parentID;
  const om = runtime.engine(parentID);
  const storage = om.getStorage();
  // Read before the units: an observation that lands in between then only makes the record older
  // than the units, never newer.
  const record = await om.getRecord(parentID, resourceIdOf(parentID));

  const map = mapRows(await sessionRows(ctx, parentID), await sessionRows(ctx, sessionID), origin.boundary);
  if (typeof map === 'string') return map;

  const { messages } = await storage.listMessages({
    threadId: parentID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  const mapped = messages.filter((message) => map.has(message.id));
  if (mapped.length === 0) {
    return record?.lastObservedAt === undefined ? 'the fork point comes before anything memory stored' : 'the parent session\'s observations go past the fork point';
  }
  const boundary = Math.max(...mapped.map((message) => new Date(message.createdAt).getTime()));
  const cursor = record?.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt).getTime();
  if (cursor !== undefined && cursor > boundary) return "the parent session's observations go past the fork point";
  const unobserved = record === null ? messages : om.getUnobservedMessages(messages, record);
  // A unit newer than the boundary belongs after the fork point; an older one the fork holds as
  // well, so it must have a copy.
  if (unobserved.some((message) => !map.has(message.id) && new Date(message.createdAt).getTime() <= boundary)) {
    return 'a message memory has not observed yet could not be matched to the fork';
  }

  const copies: MastraDBMessage[] = mapped.map((message) => ({
    ...structuredClone(message),
    id: map.get(message.id)!,
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
  }));
  const target = runtime.engine(sessionID);
  try {
    await target.persistMessages(copies, sessionID, resourceIdOf(sessionID));
    const thread = await storage.getThreadById({ threadId: parentID });
    if (thread?.metadata !== undefined) {
      await target.getStorage().patchThread({ id: sessionID, metadata: remapStrings(thread.metadata, map) });
    }
    if (record !== null) await target.getStorage().insertObservationalMemoryRecord(remapRecord(record, sessionID, map));
  } catch (error) {
    // Units without their record would be read as unobserved history; start the fork clean.
    await runtime.mirror.clear(sessionID).catch((clearError: unknown) => warn('Removing a partial fork copy failed', clearError));
    throw error;
  }
  const flags = await readFlags(ctx.storage, parentID);
  await writeFlags(ctx.storage, sessionID, { managed: true, ...(flags?.timeZone ? { timeZone: flags.timeZone } : {}) });
  runtime.status.set(sessionID, { managed: true, reason: undefined });
  return undefined;
}

/**
 * Maps parent row ids to fork row ids by position: the parent's rows up to the fork boundary that
 * OpenCode copies, against the fork's copies (src/host/history.ts). Every pair must have the same
 * row type. Returns why the rows cannot be matched instead of a map when they do not line up.
 */
export function mapRows(
  parentRows: SessionRow[],
  childRows: SessionRow[],
  boundary: { type: 'before' | 'through'; messageID: string },
): Map<string, string> | Refusal {
  const at = parentRows.findIndex((row) => row.id === boundary.messageID);
  if (at === -1) return 'the fork point is older than the parent session\'s latest compaction';
  const parent = parentRows.slice(0, boundary.type === 'before' ? at : at + 1).filter(copiedByFork);
  const child = childRows.filter((row) => forkCopy(row.id) !== undefined);
  const prefixes = new Set(child.map((row) => forkCopy(row.id)!.prefix));
  if (prefixes.size > 1 || parent.length !== child.length) return 'the fork\'s messages do not line up with the parent\'s';
  const map = new Map<string, string>();
  for (const [index, row] of parent.entries()) {
    const copied = child[index]!;
    if (copied.type !== row.type) return 'the fork\'s messages do not line up with the parent\'s';
    map.set(row.id, copied.id);
  }
  return map;
}

/**
 * The parent's record for the fork: a new live record of the fork's thread, with observed message
 * ids remapped and the ids of messages the fork lacks dropped. A buffered chunk that covers a
 * message the fork lacks is dropped whole, since its observations describe that message. Any
 * other id in the record's metadata (the engine's durable cursor among them) is remapped too.
 */
export function remapRecord(
  record: ObservationalMemoryRecord,
  sessionID: string,
  map: ReadonlyMap<string, string>,
): ObservationalMemoryRecord {
  const ids = (list: string[] | undefined) => list?.flatMap((id) => (map.has(id) ? [map.get(id)!] : []));
  const now = new Date();
  const copy = structuredClone(record);
  return {
    ...copy,
    id: randomUUID(),
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
    createdAt: now,
    updatedAt: now,
    supersededBy: null,
    observedMessageIds: ids(copy.observedMessageIds),
    bufferedMessageIds: ids(copy.bufferedMessageIds),
    bufferedObservationChunks: copy.bufferedObservationChunks
      ?.filter((chunk) => (chunk.messageIds ?? []).every((id) => map.has(id)))
      .map((chunk) => ({ ...chunk, messageIds: ids(chunk.messageIds) ?? [] })),
    ...(copy.metadata === undefined ? {} : { metadata: remapStrings(copy.metadata, map) as typeof copy.metadata }),
    isObserving: false,
    isReflecting: false,
    isBufferingObservation: false,
    isBufferingReflection: false,
  };
}

/** A copy of `value` with every string that is a parent id replaced by its fork id. */
function remapStrings<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (typeof value === 'string') return (map.get(value) ?? value) as T;
  if (Array.isArray(value)) return value.map((item) => remapStrings(item, map)) as T;
  if (value instanceof Date || typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapStrings(item, map)])) as T;
}
