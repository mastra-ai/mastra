import { signalToXmlMarkup } from '@mastra/core/agent';
import {
  formatTemporalGap,
  formatTemporalTimestamp,
  getMessagePartTimestamp,
  isTemporalGapMarker,
} from '@mastra/memory/processors';
import type { HookMessage, MastraDBMessage } from './contracts.js';

// Reminders are recomputed on every call and never stored, so they must depend only on the stored
// units and a pinned zone: a changed reminder invalidates the prompt cache after it.

interface TemporalReminder {
  precedesId: string;
  text: string;
  gapText: string;
  gapMs: number;
  timestamp: string;
  timestampMs: number;
}

/**
 * `timeZone` if `Intl` accepts it, else `'UTC'`. Pin once per session. A CLDR or ICU update can
 * still change a zone's short name (`GMT-3`), which changes every reminder of the session once.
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
 * The reminder before user unit `userId`, as Mastra's `insertTemporalGapMarkers` would write it
 * (packages/memory/src/processors/observational-memory/temporal-markers.ts), but in `timeZone`
 * instead of the process zone. Never throws.
 *
 * Deviations from Mastra: it reads the units it is given even after observation pruned them
 * (Mastra gives none, temporal-markers.ts:84), and it ignores parts of the previous unit later
 * than the user unit.
 */
export function temporalGapReminder(
  units: readonly MastraDBMessage[],
  userId: string,
  timeZone: string,
): TemporalReminder | undefined {
  const index = units.findIndex(unit => unit.id === userId);
  const user = units[index];
  if (!user || user.role !== 'user' || isTemporalGapMarker(user)) return undefined;
  const previous = units
    .slice(0, index)
    .reverse()
    .find(unit => !isTemporalGapMarker(unit));
  if (!previous) return undefined;

  const timestampMs = getMessagePartTimestamp(user, 'first');
  const gapMs = timestampMs - lastTimestampAtOrBefore(previous, timestampMs);
  // NaN: an invalid date (Mastra would print "NaN years later") or no previous part before the user unit.
  if (!Number.isFinite(gapMs)) return undefined;
  const gapText = formatTemporalGap(gapMs);
  if (!gapText) return undefined;
  // A finite timestamp past the Date range (1e17) is an invalid date.
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return undefined;

  const timestamp = formatTemporalTimestamp(date, pinTimeZone(timeZone));
  return {
    precedesId: user.id,
    text: `${gapText} \u2014 ${timestamp}`,
    gapText,
    gapMs,
    timestamp,
    timestampMs,
  };
}

/** The id-less user message to insert before the reminder's unit, as Mastra's signal renders it. */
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
  // The host accepts a plain object for its schema class type.
  return { role: 'user', content: [{ type: 'text', text }] } as unknown as HookMessage;
}

// A guard: the mirror stamps every part with its unit's time, but a previous unit that gained a
// later part must not turn the gap negative and drop a reminder already sent.
function lastTimestampAtOrBefore(unit: MastraDBMessage, limitMs: number): number {
  const last = getMessagePartTimestamp(unit, 'last');
  if (last <= limitMs) return last;
  const parts = (unit.content?.parts ?? []).flatMap(part =>
    'createdAt' in part && typeof part.createdAt === 'number' && part.createdAt <= limitMs ? [part.createdAt] : [],
  );
  return parts.at(-1) ?? Number.NaN;
}
