import { signalToXmlMarkup } from '@mastra/core/agent';
import type { HookMessage, MastraDBMessage } from './contracts.js';

// Mastra Code runs OM with `temporalMarkers: true`, which tells the model how much time passed
// before a user message that arrives after a pause. The engine does this in its processor and
// delivers the reminder through `sendSignal`, which a host that drives the engine itself does not
// have. The helpers it uses (`formatTemporalGap`, `formatTemporalTimestamp`,
// `getMessagePartTimestamp`) are not exported from `@mastra/memory`, so they are reproduced here.
//
// The reminder is a pure function of the stored units' timestamps and ids. It never reads the
// clock: the turn driver calls this on every step of a turn and again after a restart, and a
// reminder whose text changed or that disappeared between calls would invalidate the provider's
// prompt cache for every message after it. The one environmental input is the time zone of the
// formatted timestamp, which is the process zone unless `timeZone` is given, as in Mastra.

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
  gapMs: number;
  /** The user unit's formatted timestamp. */
  timestamp: string;
  timestampMs: number;
}

/**
 * Smallest gap that gets a reminder.
 * Mirrors `MIN_TEMPORAL_GAP_MS` in packages/memory/src/processors/observational-memory/date-utils.ts:509.
 */
export const MIN_TEMPORAL_GAP_MS = 10 * 60 * 1000;

/**
 * Returns the reminder that goes before the user unit `userId`, or `undefined` when the gap since
 * the unit before it is under {@link MIN_TEMPORAL_GAP_MS}, when it is the first unit of the
 * session, or when `userId` is not a user unit in `units`.
 *
 * `units` must be every stored unit of the session in order (the mirror's `stored` list), not
 * only the units that survive in the prompt: once the unit before the user message is observed
 * away, measuring from an older survivor would change the text.
 *
 * Mirrors `insertTemporalGapMarkers` in
 * packages/memory/src/processors/observational-memory/temporal-markers.ts:68-123, which only
 * runs for the newest input message of a turn; the caller picks which user units to ask about.
 */
export function temporalGapReminder(
  units: readonly TemporalUnit[],
  userId: string,
  options: { timeZone?: string } = {},
): TemporalReminder | undefined {
  const index = units.findIndex(unit => unit.id === userId);
  const user = units[index];
  if (!user || user.role !== 'user' || isTemporalGapMarker(user)) return undefined;

  // A stored marker (if the driver persists them) is not a message the gap is measured from.
  let previous: TemporalUnit | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = units[i];
    if (candidate && !isTemporalGapMarker(candidate)) {
      previous = candidate;
      break;
    }
  }
  if (!previous) return undefined;

  const timestampMs = partTimestamp(user, 'first');
  const gapMs = timestampMs - partTimestamp(previous, 'last');
  // Mastra would print "NaN years later" for an invalid date; no reminder is better.
  if (!Number.isFinite(gapMs)) return undefined;
  const gapText = formatTemporalGap(gapMs);
  if (!gapText) return undefined;

  const timestamp = formatTemporalTimestamp(new Date(timestampMs), options.timeZone);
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

/**
 * The first or last part timestamp of a unit, else its `createdAt`. Units carry part timestamps,
 * and the gap runs from the end of the previous unit to the start of the user unit.
 * Mirrors `getMessagePartTimestamp` in date-utils.ts:574-586.
 */
function partTimestamp(unit: TemporalUnit, position: 'first' | 'last'): number {
  const timestamps = unit.content?.parts
    ?.map(part => ('createdAt' in part ? part.createdAt : undefined))
    .filter((timestamp): timestamp is number => typeof timestamp === 'number');
  const timestamp = timestamps?.[position === 'first' ? 0 : timestamps.length - 1];
  if (timestamp !== undefined) return timestamp;
  return new Date(unit.createdAt).getTime();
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
 * The user unit's time, such as `01/15/2025, 2:30 PM UTC`, in `timeZone` or the process zone.
 * Mirrors `formatTemporalTimestamp` in date-utils.ts:560-572, which always uses the process zone;
 * Mastra caches the formatter at module level, which this module may not do.
 */
function formatTemporalTimestamp(date: Date, timeZone: string | undefined): string {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  };
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone }).format(date);
  } catch {
    // An unknown zone throws a RangeError; fall back to the process zone like `resolveTimeZone`
    // (date-utils.ts:18-31) so a bad setting never throws into the context hook.
    return new Intl.DateTimeFormat('en-US', options).format(date);
  }
}
