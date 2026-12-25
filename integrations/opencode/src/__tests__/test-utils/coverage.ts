import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { SessionRequestMessage } from '@opencode/plugin/promise/session';

// The turn driver's context invariant for one call: every stored unit reaches the model raw or as
// observations; every unread unit is sent raw; nothing is sent both ways except unread units, the
// retention floor and units the hook sees for the first time (`firstSeen`); no tool call loses
// its result.
//
// "Observed" is decided from the record's own data and cross-checked against the engine; taken on
// trust: the meaning of the record's fields and markers (observational-memory.ts, message-utils.ts).
//
// "Unread" comes from the test's knowledge, never the driver's state (`unreadUnits`):
// - Text the model wrote in a completed reply is not unread; a reply cut at the output limit (`cut`) is.
// - `storedOutside`: ids written through the mirror outside a call (idle, attach, fork copies),
//   never ids a hook view held; they are never new.
// - `unanswered`: the union of the unread units of every call since the last completed one, set
//   only for a reply the script makes fail; they stay unread.

type EngineRecord = Parameters<ObservationalMemory['getUnobservedMessages']>[1];

export interface CoverageInput {
  engine: Pick<ObservationalMemory, 'getUnobservedMessages'>;
  rows: MastraDBMessage[];
  record: EngineRecord | null;
  sent: ReadonlySet<string>;
  /** Units in the hook's view before the driver ran. */
  view: ReadonlySet<string>;
  checkpointSent: boolean;
  unread: ReadonlySet<string>;
  floor: ReadonlySet<string>;
  firstSeen?: ReadonlySet<string>;
}

const DURABLE_CURSOR_KEY = '__mastra_observation_cursor';

export function coveredByRecord(row: MastraDBMessage, record: EngineRecord | null, rows: MastraDBMessage[]): boolean {
  if (record === null) return false;
  const observedIds = Array.isArray(record.observedMessageIds) ? record.observedMessageIds : [];
  if (observedIds.includes(row.id)) return true;
  const lastObservedAt = record.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt);
  const durable = (record.metadata as Record<string, { lastObservedAt?: string; messageIds?: string[] }> | undefined)?.[
    DURABLE_CURSOR_KEY
  ];
  if (
    lastObservedAt !== undefined &&
    durable?.lastObservedAt === lastObservedAt.toISOString() &&
    durable.messageIds?.includes(row.id)
  ) {
    return true;
  }
  const parts = row.content.parts ?? [];
  const end = parts.findLastIndex(
    part =>
      part.type === 'data-om-observation-end' &&
      (part as { data?: { operationType?: string } }).data?.operationType !== 'reflection',
  );
  if (end !== -1) return parts.slice(end + 1).every(part => part.type.startsWith('data-om-'));
  if (lastObservedAt === undefined) return false;
  const at = new Date(row.createdAt).getTime();
  if (at !== lastObservedAt.getTime()) return at < lastObservedAt.getTime();
  // The cursor is the time of an observed unit. This is that unit unless the record lists another one there.
  return !rows.some(other => observedIds.includes(other.id) && new Date(other.createdAt).getTime() === at);
}

function isStandIn(row: MastraDBMessage): boolean {
  return (
    typeof (row.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.['mastra-om']?.cursor ===
    'number'
  );
}

export function coverageProblems(input: CoverageInput): string[] {
  const { engine, rows, record, sent, view, checkpointSent, unread, floor, firstSeen } = input;
  const engineUnobserved =
    record === null
      ? new Set(rows.map(row => row.id))
      : new Set(engine.getUnobservedMessages(rows, record).map(row => row.id));
  const observed = new Map(rows.map(row => [row.id, coveredByRecord(row, record, rows)]));
  const time = (row: MastraDBMessage) => new Date(row.createdAt).getTime();
  const problems: string[] = [];
  for (const id of unread) if (view.has(id) && !sent.has(id)) problems.push(`unread unit ${id} is not sent`);
  // A unit with no stored copy can reach the model only raw.
  const stored = new Set(rows.map(row => row.id));
  for (const id of view) {
    if (!stored.has(id) && !sent.has(id) && !unread.has(id))
      problems.push(`unit ${id} has no stored copy and is not sent`);
  }
  for (const row of rows) {
    if (isStandIn(row)) {
      // A plugin checkpoint is covered once every unit before it is observed.
      const covered = rows.every(other => isStandIn(other) || time(other) >= time(row) || observed.get(other.id));
      if (!sent.has(row.id) && !covered)
        problems.push(`plugin checkpoint ${row.id} left while it still stands in for unobserved units`);
      continue;
    }
    const covered = observed.get(row.id)!;
    if (covered === engineUnobserved.has(row.id)) {
      problems.push(`unit ${row.id}: the record says ${covered ? 'observed' : 'unobserved'}, the engine disagrees`);
    }
    if (sent.has(row.id)) {
      const exempt = unread.has(row.id) || floor.has(row.id) || firstSeen?.has(row.id) === true;
      if (covered && !exempt) problems.push(`unit ${row.id} is sent raw and as observations`);
    } else if (!covered) {
      if (view.has(row.id)) problems.push(`unit ${row.id} is neither sent nor observed`);
      else if (!checkpointSent) problems.push(`unit ${row.id} was compacted and its checkpoint is gone`);
    }
  }
  return problems;
}

/** Problems a provider would reject: an orphan tool result, a call without a result, a first message that is not a user message. */
export function invalidRequest(messages: SessionRequestMessage[]): string[] {
  const problems: string[] = [];
  const first = messages.find(message => (message as { role: string }).role !== 'system');
  if (first !== undefined && (first as { role: string }).role !== 'user')
    problems.push('first message is not a user message');
  let open = new Set<string>();
  for (const [index, message] of messages.entries()) {
    const { role, content } = message as { role: string; content: Array<{ type: string; id?: string }> };
    if (role === 'tool') {
      for (const part of content) {
        if (part.type === 'tool-result' && !open.delete(part.id!))
          problems.push(`orphan tool result ${part.id} at ${index}`);
      }
      continue;
    }
    for (const id of open) problems.push(`tool call ${id} has no result before ${index}`);
    open = new Set();
    if (role === 'assistant') {
      const results = new Set(content.filter(part => part.type === 'tool-result').map(part => part.id));
      for (const part of content) if (part.type === 'tool-call' && !results.has(part.id)) open.add(part.id!);
    }
  }
  for (const id of open) problems.push(`tool call ${id} has no result at the end`);
  return problems;
}

export interface ViewUnit {
  id: string;
  role: 'user' | 'assistant';
  origin: 'user' | 'assistant' | 'synthetic' | 'checkpoint';
  calledTools: boolean;
}

/**
 * Unread units: new units (except `storedOutside` and completed model text), the opener at steps
 * 0 and 1, `unanswered` units in view, and after a restart the newest tool step onward. A retry
 * repeats the unread units of its first attempt.
 */
export function unreadUnits(input: {
  units: ViewUnit[];
  previous: ReadonlySet<string> | undefined;
  previousUnread: ReadonlySet<string> | undefined;
  step: number;
  restarted: boolean;
  unanswered?: ReadonlySet<string>;
  storedOutside?: ReadonlySet<string>;
  cut?: ReadonlySet<string>;
}): Set<string> {
  const { units, previous, previousUnread, step, restarted, unanswered, storedOutside, cut } = input;
  for (const id of storedOutside ?? []) {
    if (previous?.has(id)) {
      throw new Error(`storedOutside lists ${id}, which a hook view held; list only units written outside a call`);
    }
  }
  const ids = units.map(unit => unit.id);
  if (
    previous !== undefined &&
    previousUnread !== undefined &&
    ids.length === previous.size &&
    ids.every(id => previous.has(id))
  ) {
    return new Set(previousUnread);
  }
  const completedText = (unit: ViewUnit) => unit.role === 'assistant' && !unit.calledTools && !cut?.has(unit.id);
  const unread = new Set(
    units
      .filter(unit => !previous?.has(unit.id) && !storedOutside?.has(unit.id) && !completedText(unit))
      .map(unit => unit.id),
  );
  const opener = units.findLast(unit => unit.origin === 'user') ?? units.findLast(unit => unit.origin === 'checkpoint');
  if (opener !== undefined && step <= 1) unread.add(opener.id);
  for (const id of unanswered ?? []) if (ids.includes(id)) unread.add(id);
  if (restarted) {
    const newest = units.findLastIndex(unit => unit.role === 'assistant');
    const from = newest === -1 ? 0 : units[newest]!.calledTools ? newest : newest + 1;
    for (const unit of units.slice(from)) unread.add(unit.id);
  }
  return unread;
}

interface TrackedSession {
  view?: Set<string>;
  unread?: Set<string>;
  firstSeen: Set<string>;
  unanswered?: Set<string>;
  cut: Set<string>;
}

/** Per-session state of {@link trackCall}; create one with `new Map()` per fake host. */
export type CallTracking = Map<string, TrackedSession>;

/**
 * Tracks one `context` call of a session and returns its unread and first-seen units for
 * {@link coverageProblems}. Call it for every call of a managed session, unchecked ones included.
 * `unanswered`: the model's reply to this call does not complete. `cut`: text replies the script
 * cut at the output limit. `known`: ids stored before the session's first tracked call, such as
 * rows a restarted host finds in its database.
 */
export function trackCall(
  state: CallTracking,
  input: {
    sessionID: string;
    units: ViewUnit[];
    step: number;
    restarted: boolean;
    unanswered?: boolean;
    storedOutside?: ReadonlySet<string>;
    cut?: Iterable<string>;
    known?: ReadonlySet<string>;
  },
): { unread: Set<string>; firstSeen: Set<string> } {
  const { sessionID, units, step, restarted, unanswered, storedOutside, cut, known } = input;
  const session: TrackedSession = state.get(sessionID) ?? { firstSeen: new Set(), cut: new Set() };
  state.set(sessionID, session);
  for (const id of cut ?? []) session.cut.add(id);
  const ids = units.map(unit => unit.id);
  const unread = unreadUnits({
    units,
    previous: session.view ?? (known === undefined ? undefined : new Set(known)),
    previousUnread: session.unread,
    step,
    restarted,
    unanswered: session.unanswered,
    storedOutside,
    cut: session.cut,
  });
  const view = session.view;
  const retry = view !== undefined && ids.length === view.size && ids.every(id => view.has(id));
  const seen = view ?? known;
  const firstSeen = retry ? session.firstSeen : new Set(ids.filter(id => !seen?.has(id)));
  if (unanswered === true) session.unanswered = new Set([...(session.unanswered ?? []), ...unread]);
  else delete session.unanswered;
  session.view = new Set(ids);
  session.unread = unread;
  session.firstSeen = firstSeen;
  return { unread, firstSeen };
}
