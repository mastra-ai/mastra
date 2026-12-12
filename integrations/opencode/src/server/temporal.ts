import { signalToXmlMarkup } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { getMessagePartTimestamp, getTemporalGapReminder } from '@mastra/memory/processors';
import type { SessionRequestMessage } from '@opencode/plugin/promise/session';

// Reminders are recomputed on every call and never stored, so they must depend only on the stored
// units and a pinned zone: a changed reminder invalidates the prompt cache after it.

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
 * The id-less user message to insert before `user` after a pause since `previous`, as Mastra's
 * signal renders it, in the pinned `timeZone` instead of the process zone. Never throws.
 */
export function temporalGapHookMessage(
  previous: MastraDBMessage,
  user: MastraDBMessage,
  timeZone: string,
): SessionRequestMessage | undefined {
  const before = partsUpTo(previous, user);
  const reminder = before && getTemporalGapReminder(before, user, timeZone);
  // A part time past the Date range: Mastra would print "Invalid Date".
  if (!reminder || Number.isNaN(new Date(reminder.timestamp).getTime())) return undefined;
  const text = signalToXmlMarkup({
    type: 'reactive',
    tagName: 'system-reminder',
    attributes: reminder.attributes,
    contents: reminder.contents,
  });
  // The host accepts a plain object for its schema class type.
  return { role: 'user', content: [{ type: 'text', text }] } as unknown as SessionRequestMessage;
}

// A guard: the mirror stamps every part with its unit's time, but a previous unit that gained a
// later part must not turn the gap negative and drop a reminder already sent.
function partsUpTo(previous: MastraDBMessage, user: MastraDBMessage): MastraDBMessage | undefined {
  const limitMs = getMessagePartTimestamp(user, 'first');
  if (getMessagePartTimestamp(previous, 'last') <= limitMs) return previous;
  const at = (part: MastraDBMessage['content']['parts'][number]) =>
    'createdAt' in part && typeof part.createdAt === 'number' ? part.createdAt : undefined;
  const parts = previous.content.parts.filter(part => (at(part) ?? limitMs) <= limitMs);
  return parts.some(part => at(part) !== undefined)
    ? { ...previous, content: { ...previous.content, parts } }
    : undefined;
}
