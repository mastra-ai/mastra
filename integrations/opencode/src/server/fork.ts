import { randomUUID } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemoryRecord } from '@mastra/core/storage';
import { remapObservationalMemoryRecord } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcActivity } from '../rpc.js';
import { copiedByFork, forkOrigin, isHostRowId, isPluginCheckpointRow, sessionModel, sessionRows } from './history.js';
import type { SessionRow } from './history.js';
import { messageOf, warn } from './log.js';
import { forkCopy, resourceIdOf } from './mirror.js';
import type { Runtime } from './runtime.js';
import { ensureThresholds } from './settings.js';
import { isPluginCheckpoint } from './turn-engine.js';
import { isManaged, noteRevert, readFlags, writeFlags } from './turn-state.js';
import { CHECKPOINT_METADATA_KEY } from './units.js';

// Stand-ins. A fork whose rows hold a plugin checkpoint gets copies of the parent's unobserved
// units behind the newest one, which no fork row maps to; without them the driver would drop the
// checkpoint. A stand-in is a parent unit the record leaves unobserved that is (1) not mapped to
// a fork row, (2) not in the parent's rows, (3) not a plugin checkpoint and (4) stored before the
// parent's stored copy of that checkpoint (`standInBound`: without a row mapping, the oldest
// stored plugin checkpoint with the same cursor; with no stored copy, (4) is dropped). Its id is
// `<forkSessionID>_<parentUnitID>`, never a row id. It names its checkpoint row (`STANDS_BEHIND`);
// a revert that deletes that row removes it and sets the revert note (src/server/revert.ts).

/** Carries no `cursor`, so a stand-in is never mistaken for a plugin checkpoint. */
const STANDS_BEHIND = 'standsBehind';

export function standsBehind(message: MastraDBMessage): string | undefined {
  if (isHostRowId(message.id)) return undefined;
  const own = (message.content.metadata as Record<string, Record<string, unknown>> | undefined)?.[
    CHECKPOINT_METADATA_KEY
  ];
  const behind = own?.[STANDS_BEHIND];
  return typeof behind === 'string' ? behind : undefined;
}

export const FORK_KIND: RpcActivity['kind'] = 'fork';

export const FORK_COPIED = 'Memory was copied from the parent session.';

const FORK_COPIED_PAST =
  'Memory was copied from the parent session, including observations of messages after the fork point.';

/** Why a copy cannot be faithful, each completing "Memory starts empty in this fork: ...". */
const REASONS = {
  lineUp: "its messages could not be matched to the parent session's",
  compacted: "the fork point is older than the parent session's latest compaction",
  pastFork: "the parent session's observations cover messages after the fork point",
  unmatched: 'some messages memory had not observed yet could not be matched to the parent session',
} as const;

type ForkOutcome = { kind: 'copied'; pastFork: boolean } | { kind: 'refused'; reason: string } | { kind: 'empty' };

/**
 * Copies the parent's units and OM record under the fork's ids (the engine has no clone with a
 * caller's id map). An unfaithful copy is refused, unless the fork's rows hold a plugin
 * checkpoint: then the record is copied anyway with the revert note. Never throws.
 */
export async function copyFork(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<void> {
  try {
    if (!runtime.options.enabled) return;
    const session = await ctx.session.get({ sessionID });
    const origin = forkOrigin(session);
    if (origin === undefined || !(await isManaged(runtime, ctx, origin.parentID))) return;
    // Before the fork's first status, so it carries thresholds.
    await ensureThresholds(runtime, ctx, sessionID, sessionModel(session));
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

async function copy(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  origin: NonNullable<ReturnType<typeof forkOrigin>>,
): Promise<ForkOutcome> {
  const parentID = origin.parentID;
  const om = runtime.engine(parentID);
  // Read before the units, so an observation landing in between leaves the record older, not newer.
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
  const bound = checkpoint === undefined ? undefined : standInBound(checkpoint, map, messages);
  const visible = new Set(parentRows.map(row => row.id));
  const standIn = new Map(
    (bound === undefined ? [] : unobserved)
      .filter(
        message =>
          !map.has(message.id) &&
          !visible.has(message.id) &&
          !isPluginCheckpoint(message) &&
          new Date(message.createdAt).getTime() < bound!,
      )
      .map(message => [message.id, localId(sessionID, message.id)]),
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
    units: messages.filter(message => all.has(message.id)),
    map: all,
    standIn: checkpoint === undefined ? undefined : { ids: new Set(standIn.keys()), behind: checkpoint.id },
  });
  if (refusal === undefined) return { kind: 'copied', pastFork: false };
  await noteRevert(runtime, sessionID, ctx.storage, Date.now());
  return { kind: 'copied', pastFork: true };
}

function localId(sessionID: string, parentUnitID: string): string {
  // No colon: it separates the two ids of an observation group's `range` attribute.
  return `${sessionID}_${parentUnitID}`;
}

interface ForkCheckpoint {
  id: string;
  cursor: number;
}

function latestPluginCheckpoint(rows: SessionRow[]): ForkCheckpoint | undefined {
  const row = rows.findLast(candidate => isPluginCheckpointRow(candidate, CHECKPOINT_METADATA_KEY));
  if (row === undefined) return undefined;
  const own = row.metadata?.[CHECKPOINT_METADATA_KEY] as { cursor: number };
  return { id: row.id, cursor: own.cursor };
}

// On the mirror's clock: the compaction row is written `running` before the hook runs and keeps
// that time (core/src/session/compaction.ts), so it precedes units the hook showed first. Of two checkpoints sharing a cursor the older is taken: it can only
// leave units out, while the newer would copy parent work from after the fork point.
function standInBound(
  checkpoint: ForkCheckpoint,
  map: ReadonlyMap<string, string>,
  messages: MastraDBMessage[],
): number {
  const parentID = [...map].find(([, forkID]) => forkID === checkpoint.id)?.[0];
  const copy =
    messages.find(message => message.id === parentID) ??
    messages.find(
      message =>
        isPluginCheckpoint(message) &&
        (message.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.[CHECKPOINT_METADATA_KEY]
          ?.cursor === checkpoint.cursor,
    );
  return copy === undefined ? Number.POSITIVE_INFINITY : new Date(copy.createdAt).getTime();
}

// Fits when the observations stop at the fork point and every unobserved unit before it has a copy.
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
  const times = messages.filter(message => map.has(message.id)).map(message => new Date(message.createdAt).getTime());
  if (cursorOfCheckpoint !== undefined) times.push(cursorOfCheckpoint);
  if (times.length === 0) return cursor === undefined ? 'empty' : REASONS.pastFork;
  const boundary = Math.max(...times);
  if (cursor !== undefined && cursor > boundary) return REASONS.pastFork;
  const lost = unobserved.some(
    message => !map.has(message.id) && !standIn.has(message.id) && new Date(message.createdAt).getTime() <= boundary,
  );
  return lost ? REASONS.unmatched : undefined;
}

// A failure part-way removes what was stored: units without their record read as unobserved.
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
  const copies: MastraDBMessage[] = units.map(message => ({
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

/** Maps parent row ids to fork row ids by position; returns the refusal reason when they do not line up. */
function mapRows(
  parentRows: SessionRow[],
  childRows: SessionRow[],
  boundary: { type: 'before' | 'through'; messageID: string },
): Map<string, string> | string {
  const at = parentRows.findIndex(row => row.id === boundary.messageID);
  if (at === -1) return REASONS.compacted;
  const parent = parentRows.slice(0, boundary.type === 'before' ? at : at + 1).filter(copiedByFork);
  const child = childRows.filter(row => forkCopy(row.id) !== undefined);
  const prefixes = new Set(child.map(row => forkCopy(row.id)!.prefix));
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
 * On top of Mastra's remap: a buffered chunk covering a unit the fork lacks is dropped whole (its
 * text and cursor reach past the fork point), and group ranges name the fork's ids, which recall reads.
 */
function remapRecord(
  record: ObservationalMemoryRecord,
  sessionID: string,
  map: ReadonlyMap<string, string>,
): ObservationalMemoryRecord {
  const copy = remapObservationalMemoryRecord(
    {
      ...record,
      bufferedObservationChunks: record.bufferedObservationChunks?.filter(chunk =>
        (chunk.messageIds ?? []).every(id => map.has(id)),
      ),
    },
    { newThreadId: sessionID, newResourceId: resourceIdOf(sessionID), messageIdMap: Object.fromEntries(map) },
  );
  const now = new Date();
  return {
    ...copy,
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
    supersededBy: null,
    activeObservations: remapRanges(copy.activeObservations, map),
    ...(copy.bufferedReflection === undefined ? {} : { bufferedReflection: remapRanges(copy.bufferedReflection, map) }),
    bufferedObservationChunks: copy.bufferedObservationChunks?.map(chunk => ({
      ...chunk,
      observations: remapRanges(chunk.observations, map),
    })),
  };
}

function remapRanges(text: string, map: ReadonlyMap<string, string>): string {
  return text.replace(/range="([^":]*):([^"]*)"/g, (_, start: string, end: string) => {
    return `range="${map.get(start) ?? start}:${map.get(end) ?? end}"`;
  });
}

function remapStrings<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (typeof value === 'string') return (map.get(value) ?? value) as T;
  if (Array.isArray(value)) return value.map(item => remapStrings(item, map)) as T;
  if (value instanceof Date || typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapStrings(item, map)])) as T;
}
