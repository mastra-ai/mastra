import { randomUUID } from 'node:crypto';
import type { ObservationalMemoryRecord } from '@mastra/core/storage';
import type { Plugin } from '@opencode/plugin';
import { copiedByFork, forkCopy, forkOrigin, isHostRowId, isPluginCheckpointRow, sessionRows } from '../host/history.js';
import type { SessionRow } from '../host/history.js';
import { CHECKPOINT_METADATA_KEY } from '../host/hook-messages.js';
import type { Activity, MastraDBMessage, Runtime } from './contracts.js';
import { isManaged, messageOf } from './history.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { isPluginCheckpoint } from './turn-engine.js';
import { noteRevert, readFlags, writeFlags } from './turn-state.js';

// Stand-ins. A fork holding a plugin checkpoint also gets copies of the parent's unobserved
// units behind its newest one: OpenCode shows them only as checkpoint text, so no fork row maps
// to them, and without copies the turn driver would see nothing unobserved behind the checkpoint
// and drop it. A stand-in is a parent unit the record leaves unobserved that is (1) not mapped to
// a fork row, (2) not visible in the parent's rows, (3) not a plugin checkpoint and (4) stored
// before the parent's stored copy of that checkpoint (`standInBound`). Without a row mapping,
// that copy is the oldest stored plugin checkpoint with the same cursor; with no stored copy,
// condition (4) is dropped. Its id is `<forkSessionID>:<parentUnitID>`, never a row id. It
// records the checkpoint row it stands behind (`STANDS_BEHIND`), and a revert that deletes that
// row removes it and sets the revert note (src/server/revert.ts).

/**
 * Key in a stand-in's plugin metadata naming the fork checkpoint row it stands behind. The entry
 * carries no `cursor`, so it is never mistaken for a plugin checkpoint.
 */
export const STANDS_BEHIND = 'standsBehind';

/**
 * The fork checkpoint row a stored stand-in stands behind, or undefined for any other unit. Only
 * a stand-in's id is not a row id (`isHostRowId` in src/host/history.ts).
 */
export function standsBehind(message: MastraDBMessage): string | undefined {
  if (isHostRowId(message.id)) return undefined;
  const own = (message.content.metadata as Record<string, Record<string, unknown>> | undefined)?.[CHECKPOINT_METADATA_KEY];
  const behind = own?.[STANDS_BEHIND];
  return typeof behind === 'string' ? behind : undefined;
}

/** The activity kind of fork entries. */
export const FORK_KIND: Activity['kind'] = 'fork';

/** The activity text when the fork starts with the parent's memory. */
export const FORK_COPIED = 'Memory was copied from the parent session.';

/** The activity text when the copy holds observations of messages after the fork point. */
export const FORK_COPIED_PAST =
  'Memory was copied from the parent session, including observations of messages after the fork point.';

/** Why a copy cannot be faithful, each completing "Memory starts empty in this fork: ...". */
const REASONS = {
  lineUp: "its messages could not be matched to the parent session's",
  compacted: "the fork point is older than the parent session's latest compaction",
  pastFork: "the parent session's observations cover messages after the fork point",
  unmatched: 'some messages memory had not observed yet could not be matched to the parent session',
} as const;

/** How a fork's copy ended. */
type ForkOutcome =
  | { kind: 'copied'; pastFork: boolean }
  | { kind: 'refused'; reason: string }
  /** The fork point comes before anything memory stored: nothing to copy and nothing to say. */
  | { kind: 'empty' };

/**
 * Gives a fork of a managed session a copy of the parent's memory: the stored units under the
 * fork's row ids, the OM record with its message ids remapped, the thread's OM metadata and the
 * session's flags. Engines have no clone that takes a caller's id map, so the copy is built from
 * the storage methods `Memory.cloneThread` uses (packages/memory/src/index.ts).
 *
 * A copy that cannot be faithful is refused, and the turn driver decides on the fork's first call
 * as for any new session, except when the fork's rows hold a checkpoint the plugin wrote: its
 * summary points at the parent's observations, so the record is copied anyway with the revert
 * note, accepting observations of messages past the fork point. The fork's activity says which
 * case applied. Never throws.
 */
export async function copyFork(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    if (!runtime.options.enabled) return;
    const origin = forkOrigin(await ctx.session.get({ sessionID }));
    if (origin === undefined || !(await isManaged(runtime, ctx, origin.parentID))) return;
    const state = runtime.session(sessionID);
    state.ctx = ctx;
    const outcome = await state.mutex.run(() => copy(runtime, ctx, sessionID, origin));
    if (outcome.kind === 'empty') return;
    const text =
      outcome.kind === 'refused'
        ? `Memory starts empty in this fork: ${outcome.reason}.`
        : outcome.pastFork
          ? FORK_COPIED_PAST
          : FORK_COPIED;
    runtime.status.activity(sessionID, { at: Date.now(), kind: FORK_KIND, text });
  } catch (error) {
    warn(`Copying memory to fork ${sessionID} failed; the fork starts without it`, error);
    runtime.status.activity(sessionID, {
      at: Date.now(),
      kind: FORK_KIND,
      text: `Memory starts empty in this fork: copying failed (${messageOf(error)}).`,
    });
  }
}

/** Decides what the fork gets and stores it. */
async function copy(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  origin: NonNullable<ReturnType<typeof forkOrigin>>,
): Promise<ForkOutcome> {
  const parentID = origin.parentID;
  const om = runtime.engine(parentID);
  // Read before the units: an observation that lands in between then only makes the record older
  // than the units, never newer.
  const record = await om.getRecord(parentID, resourceIdOf(parentID));
  const childRows = await sessionRows(ctx, sessionID);
  const parentRows = await sessionRows(ctx, parentID);
  const mapped = mapRows(parentRows, childRows, origin.boundary);
  const map = typeof mapped === 'string' ? new Map<string, string>() : mapped;
  const { messages } = await om.getStorage().listMessages({
    threadId: parentID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  const checkpoint = latestPluginCheckpoint(childRows);
  const unobserved = record === null ? messages : om.getUnobservedMessages(messages, record);
  // Stand-ins: see the rule at the top of this file.
  const bound = checkpoint === undefined ? undefined : standInBound(checkpoint, map, messages);
  const visible = new Set(parentRows.map((row) => row.id));
  const standIn = new Map(
    (bound === undefined ? [] : unobserved)
      .filter(
        (message) =>
          !map.has(message.id) &&
          !visible.has(message.id) &&
          !isPluginCheckpoint(message) &&
          new Date(message.createdAt).getTime() < bound!,
      )
      .map((message) => [message.id, localId(sessionID, message.id)]),
  );
  const refusal =
    typeof mapped === 'string'
      ? mapped
      : coverageRefusal({ record, messages, unobserved, map, standIn, cursorOfCheckpoint: checkpoint?.cursor });
  if (refusal === 'empty') return { kind: 'empty' };
  if (refusal !== undefined && checkpoint === undefined) return { kind: 'refused', reason: refusal };

  const all = new Map([...map, ...standIn]);
  await store(runtime, ctx, {
    sessionID,
    parentID,
    record,
    units: messages.filter((message) => all.has(message.id)),
    map: all,
    standIn: checkpoint === undefined ? undefined : { ids: new Set(standIn.keys()), behind: checkpoint.id },
  });
  if (refusal === undefined) return { kind: 'copied', pastFork: false };
  await noteRevert(runtime, sessionID, ctx.storage, Date.now());
  return { kind: 'copied', pastFork: true };
}

/**
 * The fork's own id for a parent unit that no fork row maps to. Stable for a fork and a parent
 * unit; it starts with the session id, so it is never a row id (`isHostRowId` in
 * src/host/history.ts) and the turn driver never sees it in a hook message.
 */
function localId(sessionID: string, parentUnitID: string): string {
  return `${sessionID}:${parentUnitID}`;
}

/** The fork's newest plugin checkpoint row. */
interface ForkCheckpoint {
  id: string;
  cursor: number;
}

/** The fork's newest plugin checkpoint row, or undefined when it holds none. */
function latestPluginCheckpoint(rows: SessionRow[]): ForkCheckpoint | undefined {
  const row = rows.findLast((candidate) => isPluginCheckpointRow(candidate, CHECKPOINT_METADATA_KEY));
  if (row === undefined) return undefined;
  const own = row.metadata?.[CHECKPOINT_METADATA_KEY] as { cursor: number };
  return { id: row.id, cursor: own.cursor };
}

/**
 * The time before which the parent's units stand behind the fork's checkpoint, on the mirror's
 * clock. The checkpoint row's own `time.created` is on another clock: OpenCode writes the row
 * before the hook runs, so a unit the hook shows first is stamped after it (src/host/history.ts).
 *
 * - With a row mapping: the `createdAt` of the parent's stored copy of that checkpoint.
 * - Without one: the parent's stored plugin checkpoint with the same cursor. Two checkpoints share
 *   a cursor when nothing was observed between them, and the stored copies keep no `keepID` that
 *   could tell them apart (the mirror stores only the plugin's own metadata, and the fork's
 *   `keepID` is a fork id). The older one is taken: it can only leave units out, which the
 *   driver's own rule then handles, while the newer one would copy parent work from after the
 *   fork point into the fork.
 * - With no stored copy found: every unit (`Infinity`). A parent that never showed the
 *   checkpoint to a call mirrored nothing after it, and the caller leaves out units visible in
 *   the parent's rows.
 */
function standInBound(checkpoint: ForkCheckpoint, map: ReadonlyMap<string, string>, messages: MastraDBMessage[]): number {
  const parentID = [...map].find(([, forkID]) => forkID === checkpoint.id)?.[0];
  const copy =
    messages.find((message) => message.id === parentID) ??
    messages.find(
      (message) =>
        isPluginCheckpoint(message) &&
        (message.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.[CHECKPOINT_METADATA_KEY]
          ?.cursor === checkpoint.cursor,
    );
  return copy === undefined ? Number.POSITIVE_INFINITY : new Date(copy.createdAt).getTime();
}

/**
 * Why the parent's memory does not fit the fork, `empty` when there is nothing to copy, or
 * undefined when it fits: the observations must stop at the fork point (the newest mapped unit,
 * or the cursor the fork's checkpoint was written at), and every unit memory has not observed
 * that lies before the fork point must have a copy in the fork, mapped or standing in.
 */
function coverageRefusal(input: {
  record: ObservationalMemoryRecord | null;
  messages: MastraDBMessage[];
  unobserved: MastraDBMessage[];
  map: ReadonlyMap<string, string>;
  standIn: ReadonlyMap<string, string>;
  cursorOfCheckpoint: number | undefined;
}): string | 'empty' | undefined {
  const { record, messages, unobserved, map, standIn, cursorOfCheckpoint } = input;
  const cursor = record?.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt).getTime();
  const times = messages.filter((message) => map.has(message.id)).map((message) => new Date(message.createdAt).getTime());
  if (cursorOfCheckpoint !== undefined) times.push(cursorOfCheckpoint);
  if (times.length === 0) return cursor === undefined ? 'empty' : REASONS.pastFork;
  const boundary = Math.max(...times);
  if (cursor !== undefined && cursor > boundary) return REASONS.pastFork;
  // A unit newer than the boundary belongs after the fork point; an older one the fork holds too.
  const lost = unobserved.some(
    (message) =>
      !map.has(message.id) && !standIn.has(message.id) && new Date(message.createdAt).getTime() <= boundary,
  );
  return lost ? REASONS.unmatched : undefined;
}

/**
 * Stores the copy: the mapped units under the fork's ids, the thread's metadata, the remapped
 * record and the flags. Each stand-in records the fork checkpoint row it stands behind, so a
 * revert that deletes that row removes it (src/server/revert.ts). A failure part-way removes what
 * was stored, since units without their record would read as unobserved history.
 */
async function store(
  runtime: Runtime,
  ctx: Plugin.Context,
  input: {
    sessionID: string;
    parentID: string;
    record: ObservationalMemoryRecord | null;
    units: MastraDBMessage[];
    map: ReadonlyMap<string, string>;
    standIn: { ids: ReadonlySet<string>; behind: string } | undefined;
  },
): Promise<void> {
  const { sessionID, parentID, record, units, map, standIn } = input;
  const target = runtime.engine(sessionID);
  const copies: MastraDBMessage[] = units.map((message) => ({
    ...message,
    id: map.get(message.id)!,
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
    ...(standIn?.ids.has(message.id)
      ? {
          content: {
            ...message.content,
            metadata: { ...message.content.metadata, [CHECKPOINT_METADATA_KEY]: { [STANDS_BEHIND]: standIn.behind } },
          },
        }
      : {}),
  }));
  try {
    if (copies.length > 0) await target.persistMessages(copies, sessionID, resourceIdOf(sessionID));
    const thread = await runtime.engine(parentID).getStorage().getThreadById({ threadId: parentID });
    if (copies.length > 0 && thread?.metadata !== undefined) {
      await target.getStorage().patchThread({ id: sessionID, metadata: remapStrings(thread.metadata, map) });
    }
    if (record !== null) await target.getStorage().insertObservationalMemoryRecord(remapRecord(record, sessionID, map));
  } catch (error) {
    await runtime.mirror
      .clear(sessionID)
      .catch((clearError: unknown) => warn('Removing a partial fork copy failed', clearError));
    throw error;
  }
  const flags = await readFlags(ctx.storage, parentID);
  await writeFlags(ctx.storage, sessionID, { managed: true, ...(flags?.timeZone ? { timeZone: flags.timeZone } : {}) });
  runtime.status.set(sessionID, { managed: true, reason: undefined });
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
): Map<string, string> | string {
  const at = parentRows.findIndex((row) => row.id === boundary.messageID);
  if (at === -1) return REASONS.compacted;
  const parent = parentRows.slice(0, boundary.type === 'before' ? at : at + 1).filter(copiedByFork);
  const child = childRows.filter((row) => forkCopy(row.id) !== undefined);
  const prefixes = new Set(child.map((row) => forkCopy(row.id)!.prefix));
  if (prefixes.size > 1 || parent.length !== child.length) return REASONS.lineUp;
  const map = new Map<string, string>();
  for (const [index, row] of parent.entries()) {
    const copied = child[index]!;
    if (copied.type !== row.type) return REASONS.lineUp;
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
    ...(copy.metadata === undefined ? {} : { metadata: remapStrings(copy.metadata, map) }),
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
