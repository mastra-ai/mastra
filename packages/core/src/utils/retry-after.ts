/**
 * Shared helpers for honoring a provider's `Retry-After` response header.
 *
 * Extracted from `processors/stream-error-retry-processor.ts` so the agent
 * model-call retry path (`stream/aisdk/v5/execute.ts`) applies the same bounded
 * semantics: a provider-controlled delay is respected but always capped, so a
 * large or hostile `Retry-After` cannot wedge a run.
 */

/** Maximum provider-controlled `Retry-After` delay honored by default. */
export const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getObjectCause(error: unknown): unknown {
  if (error instanceof Error) {
    return error.cause;
  }

  if (!isRecord(error)) {
    return undefined;
  }

  return error.cause;
}

function getHeaderValue(error: unknown, headerName: string): string | undefined {
  if (!isRecord(error) || !isRecord(error.responseHeaders)) {
    return undefined;
  }

  for (const [key, value] of Object.entries(error.responseHeaders)) {
    if (key.toLowerCase() === headerName && typeof value === 'string') {
      return value;
    }
  }

  return undefined;
}

/** `Retry-After-Ms` is always a whole number of milliseconds. */
function parseRetryAfterMsHeader(value: string): number | undefined {
  const normalizedValue = value.trim();
  if (!/^\d+$/.test(normalizedValue)) {
    return undefined;
  }

  const milliseconds = Number(normalizedValue);
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}

/** RFC 9110 weekday, month and time-of-day vocabularies. */
const WEEKDAY = 'Mon|Tue|Wed|Thu|Fri|Sat|Sun';
/** Short weekday names indexed by `Date#getUTCDay()`. */
const UTC_DAY_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_WEEKDAY = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const MONTH = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
/** `hh:mm:ss`; the ranges are enforced in `parseHttpDateParts`. */
const TIME_OF_DAY = '(\\d{2}):(\\d{2}):(\\d{2})';

/** IMF-fixdate, e.g. `Sun, 06 Nov 1994 08:49:37 GMT`. */
const IMF_FIXDATE_PATTERN = new RegExp(`^(${WEEKDAY}), (\\d{2}) (${MONTH}) (\\d{4}) ${TIME_OF_DAY} GMT$`);
/** RFC 850 date, e.g. `Sunday, 06-Nov-94 08:49:37 GMT`; its year has two digits. */
const RFC_850_PATTERN = new RegExp(`^(${LONG_WEEKDAY}), (\\d{2})-(${MONTH})-(\\d{2}) ${TIME_OF_DAY} GMT$`);
/** asctime date, e.g. `Sun Nov  6 08:49:37 1994`; the day is space-padded or two digits. */
const ASCTIME_PATTERN = new RegExp(`^(${WEEKDAY}) (${MONTH}) ( \\d|\\d{2}) ${TIME_OF_DAY} (\\d{4})$`);

/** Days in each RFC 9110 month token, February excepted: its length depends on the year. */
const MONTH_DAYS: Record<string, number> = {
  Jan: 31,
  Feb: 28,
  Mar: 31,
  Apr: 30,
  May: 31,
  Jun: 30,
  Jul: 31,
  Aug: 31,
  Sep: 30,
  Oct: 31,
  Nov: 30,
  Dec: 31,
};

/** Zero-based month index of each RFC 9110 month token. */
const MONTH_INDEX: Record<string, number> = Object.fromEntries(
  Object.keys(MONTH_DAYS).map((month, index) => [month, index]),
);

/** Days in the month named by an RFC 9110 month token. */
function daysInMonth(month: string, year: number): number {
  if (month === 'Feb') return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return MONTH_DAYS[month] ?? 0;
}

/** An HTTP-date split into its components, with `year` already resolved to four digits. */
interface HttpDateParts {
  weekday: string;
  day: string;
  month: string;
  year: string;
  hour: string;
  minute: string;
  second: string;
}

/**
 * Assembles an HTTP-date from its components and parses it, rejecting what
 * `Date.parse` would otherwise quietly normalize: a day that does not exist in
 * its month (`31 Feb` becomes `3 Mar`) and a time of day outside RFC 9110's
 * `00:00:00`-`23:59:60` (`24:00:00` becomes midnight). A leap second is folded
 * onto `:59` with its extra second added, since `Date.parse` reads `:60` as the
 * start of the minute.
 */
function parseHttpDateParts(parts: HttpDateParts, checkWeekday = true): number | undefined {
  const { day, month, year, hour, minute, second } = parts;
  const dayNumber = Number(day);
  const leapSecond = second === '60';

  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 60) return undefined;
  if (dayNumber < 1 || dayNumber > daysInMonth(month, Number(year))) return undefined;

  // Built field by field: `Date.parse` and `Date.UTC` read years 0-99 as 1900-1999.
  const date = new Date(0);
  date.setUTCFullYear(Number(year), MONTH_INDEX[month] ?? 0, dayNumber);
  date.setUTCHours(Number(hour), Number(minute), leapSecond ? 59 : Number(second), 0);
  const parsed = date.getTime();
  if (!Number.isFinite(parsed)) return undefined;
  // RFC 9110 requires the weekday to match the date.
  if (checkWeekday && parts.weekday.slice(0, 3) !== UTC_DAY_WEEKDAYS[date.getUTCDay()]) return undefined;

  return leapSecond ? parsed + 1_000 : parsed;
}

/**
 * Resolves RFC 850's two-digit year. RFC 9110 reads it with RFC 5322's base
 * mapping first — 00-49 to 20xx, 50-99 to 19xx — and then as the most recent
 * year with those digits that is not more than 50 years after `now`, so a date
 * that would land far in the future steps back a century.
 */
function rfc850Year(twoDigitYear: string, parts: Omit<HttpDateParts, 'year'>, now: number): string {
  const digits = Number(twoDigitYear);
  const base = digits < 50 ? 2000 + digits : 1900 + digits;
  // Same normalization as the final timestamp, so a leap second at the cutoff
  // is compared as the second after `:59`, not as the start of its minute.
  const candidate = parseHttpDateParts({ ...parts, year: String(base) }, false);

  const limit = new Date(now);
  limit.setUTCFullYear(limit.getUTCFullYear() + 50);

  return String(candidate !== undefined && candidate > limit.getTime() ? base - 100 : base);
}

/**
 * Parses the three HTTP-date forms of RFC 9110 §5.6.7 — IMF-fixdate, RFC 850
 * and asctime — and nothing else. Other timestamps JavaScript accepts, such as
 * ISO 8601, and dates whose day or time of day does not exist are rejected, so a
 * nonstandard header falls through to a nested one or to the consumer's own
 * backoff.
 */
function parseHttpDate(value: string, now: number): number | undefined {
  const imfFixdate = IMF_FIXDATE_PATTERN.exec(value);
  if (imfFixdate !== null) {
    const [, weekday, day, month, year, hour, minute, second] = imfFixdate;
    if (!weekday || !day || !month || !year || !hour || !minute || !second) return undefined;
    return parseHttpDateParts({ weekday, day, month, year, hour, minute, second });
  }

  const rfc850 = RFC_850_PATTERN.exec(value);
  if (rfc850 !== null) {
    const [, weekday, day, month, twoDigitYear, hour, minute, second] = rfc850;
    if (!weekday || !day || !month || !twoDigitYear || !hour || !minute || !second) return undefined;
    const year = rfc850Year(twoDigitYear, { weekday, day, month, hour, minute, second }, now);
    return parseHttpDateParts({ weekday, day, month, year, hour, minute, second });
  }

  const asctime = ASCTIME_PATTERN.exec(value);
  if (asctime === null) return undefined;

  const [, weekday, month, day, hour, minute, second, year] = asctime;
  if (!weekday || !month || !day || !hour || !minute || !second || !year) return undefined;

  // asctime carries no zone; HTTP defines it as UTC, and the canonical
  // IMF-fixdate assembled from it parses as GMT rather than in the host zone.
  return parseHttpDateParts({ weekday, day, month, year, hour, minute, second });
}

/** `Retry-After` is either delay-seconds or an HTTP-date. */
function parseRetryAfterHeader(value: string, now: number): number | undefined {
  const normalizedValue = value.trim();
  if (/^\d+$/.test(normalizedValue)) {
    const seconds = Number(normalizedValue);
    return Number.isFinite(seconds) ? seconds * 1_000 : undefined;
  }

  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalizedValue)) {
    return undefined;
  }

  const retryAt = parseHttpDate(normalizedValue, now);
  return retryAt !== undefined && retryAt > now ? retryAt - now : undefined;
}

/**
 * Reads the provider's requested retry delay from an error or any error in its
 * `cause` chain.
 *
 * `Retry-After-Ms` takes precedence over `Retry-After` because it is the more
 * precise of the two; `Retry-After` accepts both delay-seconds and HTTP-date
 * forms. Returns undefined when neither header carries a usable value.
 */
export function getRetryAfterMs(error: unknown, now = Date.now()): number | undefined {
  const visited = new WeakSet<object>();
  let candidate = error;

  while (candidate !== undefined) {
    if (isRecord(candidate)) {
      if (visited.has(candidate)) return undefined;
      visited.add(candidate);

      const retryAfterMsHeader = getHeaderValue(candidate, 'retry-after-ms');
      if (retryAfterMsHeader !== undefined) {
        const retryAfterMs = parseRetryAfterMsHeader(retryAfterMsHeader);
        if (retryAfterMs !== undefined) return retryAfterMs;
      }

      const retryAfterHeader = getHeaderValue(candidate, 'retry-after');
      if (retryAfterHeader !== undefined) {
        const retryAfterMs = parseRetryAfterHeader(retryAfterHeader, now);
        if (retryAfterMs !== undefined) return retryAfterMs;
      }
    }

    candidate = getObjectCause(candidate);
  }

  return undefined;
}

/** Clamps a delay to a finite, non-negative number of milliseconds. */
export function clampDelayMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Waits `delayMs`, resolving early if `abortSignal` fires. */
export async function waitDelay(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  const ms = clampDelayMs(delayMs);
  if (ms <= 0) return;

  if (!abortSignal) {
    await new Promise<void>(resolve => setTimeout(resolve, ms));
    return;
  }

  await new Promise<void>(resolve => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timeout) clearTimeout(timeout);
      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    };
    // Register before checking aborted to close the race window where
    // abort fires between the check and addEventListener.
    abortSignal.addEventListener('abort', onAbort, { once: true });
    if (abortSignal.aborted) {
      onAbort();
      return;
    }
    timeout = setTimeout(() => {
      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}
