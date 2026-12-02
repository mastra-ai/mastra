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
const LONG_WEEKDAY = 'Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday';
const MONTH = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const TIME_OF_DAY = '\\d{2}:\\d{2}:\\d{2}';

/** IMF-fixdate, e.g. `Sun, 06 Nov 1994 08:49:37 GMT`; captures the day and month. */
const IMF_FIXDATE_PATTERN = new RegExp(`^(?:${WEEKDAY}), (\\d{2}) (${MONTH}) \\d{4} ${TIME_OF_DAY} GMT$`);
/** RFC 850 date, e.g. `Sunday, 06-Nov-94 08:49:37 GMT`; captures the day and month (its year is two digits). */
const RFC_850_PATTERN = new RegExp(`^(?:${LONG_WEEKDAY}), (\\d{2})-(${MONTH})-\\d{2} ${TIME_OF_DAY} GMT$`);
/** asctime date, e.g. `Sun Nov  6 08:49:37 1994`; the day is space-padded or two digits. */
const ASCTIME_PATTERN = new RegExp(`^(${WEEKDAY}) (${MONTH}) ( \\d|\\d{2}) (${TIME_OF_DAY}) (\\d{4})$`);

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

/** Parses a timestamp whose own string names GMT. */
function parseUtcTimestamp(value: string): number | undefined {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Days in the month named by an RFC 9110 month token. */
function daysInMonth(month: string, year: number): number {
  if (month === 'Feb') return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return MONTH_DAYS[month] ?? 0;
}

/**
 * Parses a syntactically valid HTTP-date, rejecting a day that does not exist in
 * the month it names: `Date.parse` silently rolls such a day forward (`31 Feb`
 * becomes `3 Mar`) rather than failing. The year is read back from the parse
 * itself, which also covers RFC 850's two-digit year.
 */
function parseCalendarDate(value: string, day: number, month: string): number | undefined {
  const parsed = parseUtcTimestamp(value);
  if (parsed === undefined) return undefined;

  return day >= 1 && day <= daysInMonth(month, new Date(parsed).getUTCFullYear()) ? parsed : undefined;
}

/**
 * Parses the three HTTP-date forms of RFC 9110 §5.6.7 — IMF-fixdate, RFC 850
 * and asctime — and nothing else. Other timestamps JavaScript accepts, such as
 * ISO 8601, and dates whose day does not exist are rejected, so a nonstandard
 * header falls through to a nested one or to the consumer's own backoff.
 */
function parseHttpDate(value: string): number | undefined {
  const imfFixdate = IMF_FIXDATE_PATTERN.exec(value);
  if (imfFixdate !== null) {
    const [, day, month] = imfFixdate;
    if (!day || !month) return undefined;
    return parseCalendarDate(value, Number(day), month);
  }

  const rfc850 = RFC_850_PATTERN.exec(value);
  if (rfc850 !== null) {
    const [, day, month] = rfc850;
    if (!day || !month) return undefined;
    return parseCalendarDate(value, Number(day), month);
  }

  const asctime = ASCTIME_PATTERN.exec(value);
  if (asctime === null) return undefined;

  const [, weekday, month, day, timeOfDay, year] = asctime;
  if (!weekday || !month || !day || !timeOfDay || !year) return undefined;

  // asctime carries no zone; HTTP defines it as UTC, so canonicalize it to
  // IMF-fixdate, which parses as GMT, rather than let the host time zone decide.
  const canonical = `${weekday}, ${day.trim().padStart(2, '0')} ${month} ${year} ${timeOfDay} GMT`;
  return parseCalendarDate(canonical, Number(day), month);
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

  const retryAt = parseHttpDate(normalizedValue);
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
