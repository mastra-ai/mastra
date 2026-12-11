import type { HookMessage, MastraDBMessage, ObservationalMemory } from '../../src/server/contracts.js';

// The context invariant of the turn driver, checked against what was stored and observed at the
// time of one call: every stored unit reaches the model, raw in the request or as observations;
// every unit the model has not read is sent raw; nothing reaches the model both ways except what
// the engine keeps on purpose; and no tool call is separated from its result.
//
// "Observed" is decided here from the record's own data (observed ids, the durable cursor ids,
// the cursor time against the unit's stored `createdAt`, the unit's end marker), not by the
// engine function the driver uses, and the engine's verdict is cross-checked: a disagreement is a
// violation too. Taken on trust: the meaning of the record's fields and of the engine's marker
// parts, as packages/memory/src/processors/observational-memory/observational-memory.ts
// (`getUnobservedMessages`) and message-utils.ts define them.
//
// "Unread" is decided by the test from what it knows, never from the driver's state
// (`unreadUnits`). Three rules shape it:
// - An assistant unit holding only text the model wrote is never unread: the model wrote it, so
//   a finished turn's final reply that idle mirroring or attach stored and observed may reach
//   the next turn as observations only. The duplicate check still applies to it.
// - Units stored outside the `context` hook (idle mirroring, attach, fork copies) are passed as
//   `storedOutside` and are never new to a call, since no request has carried them yet in a way
//   the model had to answer.
// - Units sent to a call whose reply did not complete (a stream that failed or was interrupted)
//   stay unread until a call completes with them, whatever new user units arrive: the caller
//   passes them as `unanswered`.

/** The engine's record, as the engine's own functions take it. */
type EngineRecord = Parameters<ObservationalMemory['getUnobservedMessages']>[1];

/** One call as the test saw it. */
export interface CoverageInput {
  engine: Pick<ObservationalMemory, 'getUnobservedMessages'>;
  /** Every stored unit of the session at the time of the call. */
  rows: MastraDBMessage[];
  /** The session's record at the time of the call, or null before the first one. */
  record: EngineRecord | null;
  /** Ids of the messages the model received. */
  sent: ReadonlySet<string>;
  /** Ids of the units in the hook's view before the driver ran. */
  view: ReadonlySet<string>;
  /** Whether a checkpoint was sent, which carries the units OpenCode compacted as text. */
  checkpointSent: boolean;
  /** Units the model has not read at this call; they must be sent raw. */
  unread: ReadonlySet<string>;
  /** Units the retention floor keeps; they may be sent although observed. */
  floor: ReadonlySet<string>;
}

/** The record's key for the durable observation cursor (message-utils.ts in the engine). */
const DURABLE_CURSOR_KEY = '__mastra_observation_cursor';

/** Whether the record covers the stored unit `row`, decided from the record's own data. */
export function coveredByRecord(row: MastraDBMessage, record: EngineRecord | null): boolean {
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
    (part) =>
      part.type === 'data-om-observation-end' &&
      (part as { data?: { operationType?: string } }).data?.operationType !== 'reflection',
  );
  if (end !== -1) return parts.slice(end + 1).every((part) => part.type.startsWith('data-om-'));
  if (lastObservedAt === undefined) return false;
  const at = new Date(row.createdAt).getTime();
  // With observed ids on the record, a unit at the cursor time is told apart by id, so only an
  // older one is covered by time; without them the cursor time itself is covered.
  return observedIds.length > 0 ? at < lastObservedAt.getTime() : at <= lastObservedAt.getTime();
}

/** Whether a stored unit is a checkpoint the plugin wrote (numeric `mastra-om.cursor`). */
function isStandIn(row: MastraDBMessage): boolean {
  return typeof (row.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.['mastra-om']?.cursor === 'number';
}

/** The invariant's violations for one call, empty when it holds. */
export function coverageProblems(input: CoverageInput): string[] {
  const { engine, rows, record, sent, view, checkpointSent, unread, floor } = input;
  const engineUnobserved =
    record === null ? new Set(rows.map((row) => row.id)) : new Set(engine.getUnobservedMessages(rows, record).map((row) => row.id));
  const observed = new Map(rows.map((row) => [row.id, coveredByRecord(row, record)]));
  const time = (row: MastraDBMessage) => new Date(row.createdAt).getTime();
  const problems: string[] = [];
  for (const id of unread) if (view.has(id) && !sent.has(id)) problems.push(`unread unit ${id} is not sent`);
  for (const row of rows) {
    if (isStandIn(row)) {
      // Never observed by design: it stands in for the stored units before it, so it is covered
      // once all of them are.
      const covered = rows.every((other) => isStandIn(other) || time(other) >= time(row) || observed.get(other.id));
      if (!sent.has(row.id) && !covered) problems.push(`plugin checkpoint ${row.id} left while it still stands in for unobserved units`);
      continue;
    }
    const covered = observed.get(row.id)!;
    if (covered === engineUnobserved.has(row.id)) {
      problems.push(`unit ${row.id}: the record says ${covered ? 'observed' : 'unobserved'}, the engine disagrees`);
    }
    if (sent.has(row.id)) {
      if (covered && !unread.has(row.id) && !floor.has(row.id)) problems.push(`unit ${row.id} is sent raw and as observations`);
    } else if (!covered) {
      if (view.has(row.id)) problems.push(`unit ${row.id} is neither sent nor observed`);
      else if (!checkpointSent) problems.push(`unit ${row.id} was compacted and its checkpoint is gone`);
    }
  }
  return problems;
}

/**
 * Problems that would make a provider reject the request: a tool result whose call is not in the
 * assistant message right before it, a call with no result, or a first message that is not a user
 * message. Empty when the request is valid.
 */
export function invalidRequest(messages: HookMessage[]): string[] {
  const problems: string[] = [];
  const first = messages.find((message) => (message as { role: string }).role !== 'system');
  if (first !== undefined && (first as { role: string }).role !== 'user') problems.push('first message is not a user message');
  let open = new Set<string>();
  for (const [index, message] of messages.entries()) {
    const { role, content } = message as { role: string; content: Array<{ type: string; id?: string }> };
    if (role === 'tool') {
      for (const part of content) {
        if (part.type === 'tool-result' && !open.delete(part.id!)) problems.push(`orphan tool result ${part.id} at ${index}`);
      }
      continue;
    }
    for (const id of open) problems.push(`tool call ${id} has no result before ${index}`);
    open = new Set();
    if (role === 'assistant') {
      const results = new Set(content.filter((part) => part.type === 'tool-result').map((part) => part.id));
      for (const part of content) if (part.type === 'tool-call' && !results.has(part.id)) open.add(part.id!);
    }
  }
  for (const id of open) problems.push(`tool call ${id} has no result at the end`);
  return problems;
}

/** A unit of the hook's view, as the unread rule needs it. */
export interface ViewUnit {
  id: string;
  role: 'user' | 'assistant';
  origin: 'user' | 'assistant' | 'synthetic' | 'checkpoint';
  calledTools: boolean;
}

/**
 * The units the model has not read at one call, decided by the test from what it knows (see the
 * header for the rules on text the model wrote, units stored outside the hook, and calls whose
 * reply did not complete):
 * - units new to this call, except those in `storedOutside`;
 * - the unit that opened the turn, at steps 0 and 1;
 * - units in `unanswered` still in view;
 * - after a restart, the newest assistant unit that called tools and everything after it.
 * A retry (the same view again) has the unread units of the attempt it repeats. An assistant
 * unit holding only text is never in the result.
 */
export function unreadUnits(input: {
  units: ViewUnit[];
  previous: ReadonlySet<string> | undefined;
  previousUnread: ReadonlySet<string> | undefined;
  step: number;
  restarted: boolean;
  /** Units sent to calls whose reply did not complete, since the last call that completed. */
  unanswered?: ReadonlySet<string>;
  /** Units written into the mirror outside the `context` hook: idle mirroring, attach, fork copies. */
  storedOutside?: ReadonlySet<string>;
}): Set<string> {
  const { units, previous, previousUnread, step, restarted, unanswered, storedOutside } = input;
  const ids = units.map((unit) => unit.id);
  const modelText = new Set(units.filter((unit) => unit.role === 'assistant' && !unit.calledTools).map((unit) => unit.id));
  /** Drops text the model wrote, which it has read by writing it. */
  const readable = (set: Set<string>) => new Set([...set].filter((id) => !modelText.has(id)));
  if (previous !== undefined && previousUnread !== undefined && ids.length === previous.size && ids.every((id) => previous.has(id))) {
    return readable(new Set(previousUnread));
  }
  const unread = new Set(ids.filter((id) => !previous?.has(id) && !storedOutside?.has(id)));
  const opener = units.findLast((unit) => unit.origin === 'user') ?? units.findLast((unit) => unit.origin === 'checkpoint');
  if (opener !== undefined && step <= 1) unread.add(opener.id);
  for (const id of unanswered ?? []) if (ids.includes(id)) unread.add(id);
  if (restarted) {
    const newest = units.findLastIndex((unit) => unit.role === 'assistant');
    const from = newest === -1 ? 0 : units[newest]!.calledTools ? newest : newest + 1;
    for (const unit of units.slice(from)) unread.add(unit.id);
  }
  return readable(unread);
}
