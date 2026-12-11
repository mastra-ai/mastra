import { signalToXmlMarkup } from '@mastra/core/agent';
import type { HookMessage, MastraDBMessage } from './contracts.js';

// Mastra Code runs OM with `temporalMarkers: true`, which tells the model how much time passed
// before a user message that arrives after a pause. The engine does this in its processor and
// delivers the reminder through `sendSignal`, which a host that drives the engine itself does not
// have. The helpers it uses (`formatTemporalGap`, `formatTemporalTimestamp`,
// `getMessagePartTimestamp`) are not exported from `@mastra/memory`, so they are reproduced here.
//
// The plugin does not store reminders. The turn driver recomputes them on every call, for every
// surviving user unit, so a reminder must come out identical on every call and in every process
// for the same stored history: a changed or missing reminder invalidates the provider's prompt
// cache for every message after it. The inputs are therefore the stored units' ids and
// timestamps plus a time zone the driver pins per session. Neither the clock nor the process
// time zone is read.

/** The fields of a stored unit the reminder reads. Stored units are `MastraDBMessage`s. */
export type TemporalUnit = Pick<MastraDBMessage, 'id' | 'role' | 'createdAt' | 'content'>;

/** A temporal gap reminder and the unit it is placed before. */
export interface TemporalReminder {
  /** Id of the user unit the reminder goes before. */
  precedesId: string;
  /** The reminder text, such as `2 hours 5 minutes later — 01/15/2025, 2:30 PM UTC`. */
  text: string;
  /** The gap phrase alone, such as `2 hours 5 minutes later`. */
  gapText: string;
  /** Milliseconds from the end of the previous unit to the start of the user unit. */
  gapMs: number;
  /** The user unit's formatted timestamp. */
  timestamp: string;
  /** The user unit's start, in epoch milliseconds. */
  timestampMs: number;
}

/**
 * Smallest gap that gets a reminder.
 * Mirrors `MIN_TEMPORAL_GAP_MS` in packages/memory/src/processors/observational-memory/date-utils.ts:509.
 */
const MIN_TEMPORAL_GAP_MS = 10 * 60 * 1000;

/**
 * Returns `timeZone` when `Intl` accepts it, otherwise `'UTC'`. The turn driver calls this once
 * when it pins a session's zone (for example with the process zone at the session's first call)
 * and stores the result, so every later call formats in the same zone on any machine.
 *
 * The pinned zone keeps the text stable only while the runtime's zone data renders it the same
 * way. A CLDR or ICU update can change a short zone name such as `GMT-3`, or reject a zone it
 * accepted before, and then the text of every reminder in the session changes once.
 */
export function pinTimeZone(timeZone: string | undefined): string {
  if (!timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/**
 * Returns the reminder that goes before the user unit `userId`, or `undefined` when the gap since
 * the unit before it is under 10 minutes, when it is the first unit of the session, when `userId`
 * is not a user unit in `units`, or when a timestamp is not a valid date. Never throws.
 *
 * `units` is every stored unit of the session in order (the mirror's `stored` list), because the
 * gap is measured from the stored unit right before the user unit whether or not that unit is
 * still in the prompt.
 *
 * `timeZone` is required and should come from {@link pinTimeZone}; an invalid zone is treated as
 * `'UTC'`. Mastra formats in the process zone, but a session resumed on a machine in another
 * zone would then get a different text for every reminder and lose its prompt cache from the
 * first one on.
 *
 * Mirrors `insertTemporalGapMarkers` in
 * packages/memory/src/processors/observational-memory/temporal-markers.ts:68-123, which only
 * runs for the newest input message of a turn; the caller picks which user units to ask about.
 * Known divergence: once observation has pruned everything before the newest input from the
 * turn's message list, Mastra gives no reminder (temporal-markers.ts:84), while this function
 * still gives one because it reads the full stored list. The guard in
 * {@link lastTimestampAtOrBefore} is a second divergence: when the previous unit has a part later
 * than the user unit's first part, Mastra measures from that part and this function ignores it.
 */
export function temporalGapReminder(
  units: readonly TemporalUnit[],
  userId: string,
  timeZone: string,
): TemporalReminder | undefined {
  const index = units.findIndex(unit => unit.id === userId);
  const user = units[index];
  if (!user || user.role !== 'user' || isTemporalGapMarker(user)) return undefined;

  // Mastra skips stored markers when looking for the previous message. The plugin stores none,
  // so this only keeps the two implementations equal on the same input.
  let previous: TemporalUnit | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = units[i];
    if (candidate && !isTemporalGapMarker(candidate)) {
      previous = candidate;
      break;
    }
  }
  if (!previous) return undefined;

  const timestampMs = firstTimestamp(user);
  const gapMs = timestampMs - lastTimestampAtOrBefore(previous, timestampMs);
  // NaN comes from an invalid date, where Mastra would print "NaN years later", or from
  // `lastTimestampAtOrBefore` finding no part at or before the user unit. Both give no reminder.
  if (!Number.isFinite(gapMs)) return undefined;
  const gapText = formatTemporalGap(gapMs);
  if (!gapText) return undefined;

  // A finite number past the `Date` range (such as 1e17) gives an invalid date, and formatting
  // an invalid date throws a RangeError into the context hook.
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return undefined;

  const timestamp = formatTemporalTimestamp(date, pinTimeZone(timeZone));
  return {
    precedesId: user.id,
    // The em dash is part of Mastra's text (temporal-markers.ts:9-11) and is kept as written.
    text: `${gapText} \u2014 ${timestamp}`,
    gapText,
    gapMs,
    timestamp,
    timestampMs,
  };
}

/**
 * Builds the hook message to insert right before the first hook message of the reminder's unit.
 *
 * Mastra sends the reminder as a `reactive` signal with tag `system-reminder` and these attributes
 * (temporal-markers.ts:35-44,113-122). The model receives it as a separate user message whose text
 * is `signalToXmlMarkup` of that signal (`signalToLLMMessage` in packages/core/src/agent/signals.ts),
 * so the same function builds the text here. The message has no id because it is not an OpenCode row.
 */
export function temporalGapHookMessage(reminder: TemporalReminder): HookMessage {
  const text = signalToXmlMarkup({
    type: 'reactive',
    tagName: 'system-reminder',
    attributes: {
      type: 'temporal-gap',
      gapText: reminder.gapText,
      gapMs: reminder.gapMs,
      timestamp: reminder.timestamp,
      timestampMs: reminder.timestampMs,
      precedesMessageId: reminder.precedesId,
    },
    contents: reminder.text,
  });
  // HookMessage's user variant is a schema class type; the host accepts a plain object of the same
  // shape, as it does for every message hooks add.
  return { role: 'user', content: [{ type: 'text', text }] } as unknown as HookMessage;
}

/**
 * Whether a unit is a stored temporal marker.
 * Mirrors `isTemporalGapMarker` in date-utils.ts:588-590.
 */
function isTemporalGapMarker(unit: TemporalUnit): boolean {
  return unit.id.startsWith('__temporal_');
}

/** The numeric `createdAt` of each part, in part order. */
function partTimestamps(unit: TemporalUnit): number[] {
  return (unit.content?.parts ?? [])
    .map(part => (part && typeof part === 'object' && 'createdAt' in part ? part.createdAt : undefined))
    .filter((timestamp): timestamp is number => typeof timestamp === 'number');
}

/**
 * The first part timestamp of a unit, else its `createdAt`.
 * Mirrors `getMessagePartTimestamp(message, 'first')` in date-utils.ts:574-586.
 */
function firstTimestamp(unit: TemporalUnit): number {
  return partTimestamps(unit)[0] ?? new Date(unit.createdAt).getTime();
}

/**
 * The last part timestamp of a unit that is at or before `limitMs`. A unit with no part
 * timestamps falls back to its `createdAt`; a unit whose part timestamps are all later than
 * `limitMs` gives `NaN`, so no reminder is produced.
 * Mirrors `getMessagePartTimestamp(message, 'last')` in date-utils.ts:574-586, plus the limit.
 *
 * The limit is a guard. In this plugin every part of a unit carries the unit's own `createdAt`
 * and stored units never change, so normally no part is later than the next unit. If a previous
 * unit did gain a part after a queued user message was stored, measuring from that part would
 * turn the gap negative and remove a reminder the driver already inserted on earlier calls.
 */
function lastTimestampAtOrBefore(unit: TemporalUnit, limitMs: number): number {
  const timestamps = partTimestamps(unit);
  if (timestamps.length === 0) return new Date(unit.createdAt).getTime();
  return timestamps.filter(timestamp => timestamp <= limitMs).at(-1) ?? Number.NaN;
}

/**
 * The gap phrase, such as `1 hour 26 minutes later`, or `null` under the threshold.
 * Mirrors `formatTemporalGap` in date-utils.ts:511-558.
 */
function formatTemporalGap(diffMs: number): string | null {
  if (diffMs < MIN_TEMPORAL_GAP_MS) return null;

  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const week = 7 * day;
  const month = 30 * day;
  const year = 365 * day;

  /** `1 hour`, `2 hours`. */
  const formatUnit = (value: number, unit: string) => `${value} ${unit}${value === 1 ? '' : 's'}`;

  if (diffMs < hour) {
    const minutes = Math.max(1, Math.round(diffMs / minute));
    return `${formatUnit(minutes, 'minute')} later`;
  }

  /** Whole primary units plus whole secondary units of the remainder, the second one dropped at zero. */
  const formatTwoUnits = (primaryMs: number, primaryUnit: string, secondaryMs: number, secondaryUnit: string) => {
    const primary = Math.floor(diffMs / primaryMs);
    const secondary = Math.floor((diffMs - primary * primaryMs) / secondaryMs);
    const parts = [formatUnit(primary, primaryUnit)];
    if (secondary > 0) parts.push(formatUnit(secondary, secondaryUnit));
    return `${parts.join(' ')} later`;
  };

  if (diffMs < day) return formatTwoUnits(hour, 'hour', minute, 'minute');
  if (diffMs < week) return formatTwoUnits(day, 'day', hour, 'hour');
  if (diffMs < month) return formatTwoUnits(week, 'week', day, 'day');
  if (diffMs < year) return formatTwoUnits(month, 'month', week, 'week');
  return formatTwoUnits(year, 'year', month, 'month');
}

/**
 * The user unit's time, such as `01/15/2025, 2:30 PM UTC`, in a zone `pinTimeZone` accepted.
 * Mirrors `formatTemporalTimestamp` in date-utils.ts:560-572, which uses the process zone and
 * caches the formatter at module level; this module takes the zone as input and keeps no state.
 */
function formatTemporalTimestamp(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short',
    timeZone,
  }).format(date);
}
