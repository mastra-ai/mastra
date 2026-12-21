import { describe, expect, it } from 'vitest';

import { clampDelayMs, getRetryAfterMs } from './retry-after';

const NOW = Date.parse('2026-09-15T12:00:00.000Z');
const EARLY_NOW = 1_000_000;
const ASCTIME_NOW = Date.parse('2026-09-05T12:00:00.000Z');
/** Clocks that `Date.parse` normalizes the impossible dates below onto. */
const FEB_31_NOW = Date.parse('2026-03-03T12:00:00.000Z');
const FEB_29_2026_NOW = Date.parse('2026-03-01T12:00:00.000Z');
const LEAP_DAY_NOW = Date.parse('2028-02-29T12:00:00.000Z');
const MONTH_END_NOW = Date.parse('2026-08-31T12:00:00.000Z');

/** A day that does not exist in its month, in each of the three HTTP-date forms, with a clock it normalizes onto. */
const IMPOSSIBLE_CALENDAR_DATES: Array<[string, number]> = [
  ['Tue, 31 Feb 2026 12:00:05 GMT', FEB_31_NOW],
  ['Tuesday, 31-Feb-26 12:00:05 GMT', FEB_31_NOW],
  ['Tue Feb 31 12:00:05 2026', FEB_31_NOW],
  ['Tue, 29 Feb 2026 12:00:05 GMT', FEB_29_2026_NOW],
  ['Tuesday, 29-Feb-26 12:00:05 GMT', FEB_29_2026_NOW],
  ['Tue Feb 29 12:00:05 2026', FEB_29_2026_NOW],
];

/** Clocks from the review of the previous head, where `Date.parse` normalizes the times below. */
const DEC_31_2026_NOW = Date.parse('2026-12-31T23:59:55.000Z');
const SEP_15_2026_NOW = Date.parse('2026-09-15T11:59:55.000Z');
const SEP_15_MIDNIGHT_NOW = Date.parse('2026-09-14T23:59:55.000Z');
const SEP_15_LATE_NOW = Date.parse('2026-09-15T23:59:54.000Z');
const SEP_15_NOON_NOW = Date.parse('2026-09-15T12:00:00.000Z');
const AUG_31_2026_NOW = Date.parse('2026-08-31T23:59:55.000Z');
/** Clocks before 1950, where RFC 850 dates carrying `49` or `00` have to decide on a century. */
const JAN_1960_NOW = Date.parse('1960-01-01T00:00:00.000Z');
const FEB_1949_NOW = Date.parse('1949-02-01T00:00:00.000Z');

/** A time of day outside RFC 9110's `00:00:00`-`23:59:60`, in each HTTP-date form, with a clock it normalizes onto. */
const OUT_OF_RANGE_TIMES_OF_DAY: Array<[string, number]> = [
  ['Thu, 31 Dec 2026 24:00:00 GMT', DEC_31_2026_NOW],
  ['Thursday, 31-Dec-26 24:00:00 GMT', DEC_31_2026_NOW],
  ['Thu Dec 31 24:00:00 2026', DEC_31_2026_NOW],
  ['Tue, 15 Sep 2026 12:00:61 GMT', SEP_15_2026_NOW],
  ['Tuesday, 15-Sep-26 12:00:61 GMT', SEP_15_2026_NOW],
  ['Tue Sep 15 12:00:61 2026', SEP_15_2026_NOW],
];

/** RFC 850 dates whose two-digit year is more than 50 years ahead of the clock, so HTTP reads the previous century. */
const RFC_850_YEARS_IN_THE_PAST: Array<[string, number]> = [
  ['Saturday, 01-Jan-49 00:00:05 GMT', JAN_1960_NOW],
  ['Tuesday, 29-Feb-00 12:00:05 GMT', FEB_1949_NOW],
];

/** Four-digit years below 100, which `Date.parse` would read as 19xx or 20xx, with a clock in the year they would land on. */
const SEP_15_2025_NOW = Date.parse('2025-09-15T12:00:00.000Z');
const EARLY_FOUR_DIGIT_YEARS: Array<[string, number]> = [
  ['Mon, 15 Sep 0025 12:00:05 GMT', SEP_15_2025_NOW],
  ['Mon Sep 15 12:00:05 0025', SEP_15_2025_NOW],
];

function errorWithHeaders(responseHeaders: Record<string, string>, cause?: unknown) {
  return { responseHeaders, cause };
}

/** Runs `run` with the host time zone set to `zone`, restoring the previous value afterwards. */
function withProcessZone<T>(zone: string, run: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

describe('getRetryAfterMs', () => {
  it('parses delay-seconds', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': '5' }), NOW)).toBe(5_000);
  });

  it('prefers Retry-After-Ms over Retry-After', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': '5', 'retry-after-ms': '250' }), NOW)).toBe(250);
  });

  it('parses a future HTTP-date', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Tue, 15 Sep 2026 12:00:05 GMT' }), NOW)).toBe(5_000);
  });

  it('ignores an expired HTTP-date', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Tue, 15 Sep 2026 11:59:55 GMT' }), NOW)).toBeUndefined();
  });

  it('reads a legacy asctime HTTP-date as UTC', () => {
    withProcessZone('America/New_York', () => {
      expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Tue Sep 15 12:00:05 2026' }), NOW)).toBe(5_000);
    });
  });

  it('reads an asctime HTTP-date with a space-padded day as UTC', () => {
    withProcessZone('America/New_York', () => {
      expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Sat Sep  5 12:00:05 2026' }), ASCTIME_NOW)).toBe(5_000);
    });
  });

  it('parses an RFC 850 HTTP-date', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Tuesday, 15-Sep-26 12:00:05 GMT' }), NOW)).toBe(5_000);
  });

  it('ignores an ISO timestamp and falls through to the cause chain', () => {
    const inner = errorWithHeaders({ 'retry-after': '5' });
    const outer = errorWithHeaders({ 'retry-after': '2026-09-16T12:00:05Z' }, inner);

    expect(getRetryAfterMs(outer, NOW)).toBe(5_000);
  });

  it.each(['2026-09-16T12:00:05Z', 'Tue, 15 Sep 2026 12:00:05 +0000'])(
    'ignores non-HTTP date Retry-After value %s',
    value => {
      expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), NOW)).toBeUndefined();
    },
  );

  it.each(IMPOSSIBLE_CALENDAR_DATES)('ignores HTTP-date %s that names an impossible calendar date', (value, now) => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBeUndefined();
  });

  it.each(IMPOSSIBLE_CALENDAR_DATES)(
    'falls through to the cause chain after the impossible HTTP-date %s',
    (value, now) => {
      const inner = errorWithHeaders({ 'retry-after': '30' });
      const outer = errorWithHeaders({ 'retry-after': value }, inner);

      expect(getRetryAfterMs(outer, now)).toBe(30_000);
    },
  );

  it.each([
    ['Tue, 29 Feb 2028 12:00:05 GMT', LEAP_DAY_NOW],
    ['Tuesday, 29-Feb-28 12:00:05 GMT', LEAP_DAY_NOW],
    ['Tue Feb 29 12:00:05 2028', LEAP_DAY_NOW],
    ['Mon, 31 Aug 2026 12:00:05 GMT', MONTH_END_NOW],
  ])('parses HTTP-date %s whose calendar date exists', (value, now) => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBe(5_000);
  });

  it.each([
    'Mon, 15 Sep 2026 12:00:05 GMT',
    'Monday, 15-Sep-26 12:00:05 GMT',
    'Mon Sep 15 12:00:05 2026',
    'Tue, 15 Sep 0026 12:00:05 GMT',
  ])('falls through to the cause chain after the HTTP-date %s whose weekday or year does not match', value => {
    const now = Date.parse('2026-09-15T12:00:00.000Z');
    const inner = errorWithHeaders({ 'retry-after': '30' });
    const outer = errorWithHeaders({ 'retry-after': value }, inner);

    expect(getRetryAfterMs(outer, now)).toBe(30_000);
  });

  it.each(OUT_OF_RANGE_TIMES_OF_DAY)('ignores HTTP-date %s whose time of day is out of range', (value, now) => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBeUndefined();
  });

  it.each(OUT_OF_RANGE_TIMES_OF_DAY)(
    'falls through to the cause chain after the out-of-range HTTP-date %s',
    (value, now) => {
      const inner = errorWithHeaders({ 'retry-after': '30' });
      const outer = errorWithHeaders({ 'retry-after': value }, inner);

      expect(getRetryAfterMs(outer, now)).toBe(30_000);
    },
  );

  it.each(['Tue, 15 Sep 2026 12:60:00 GMT', 'Tue, 15 Sep 2026 99:00:00 GMT'])(
    'ignores HTTP-date %s whose minute or hour is beyond the range',
    value => {
      expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), SEP_15_2026_NOW)).toBeUndefined();
    },
  );

  it.each(RFC_850_YEARS_IN_THE_PAST)(
    'ignores RFC 850 date %s whose two-digit year resolves more than 50 years ahead',
    (value, now) => {
      expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBeUndefined();
    },
  );

  it.each(RFC_850_YEARS_IN_THE_PAST)('falls through to the cause chain after the RFC 850 date %s', (value, now) => {
    const inner = errorWithHeaders({ 'retry-after': '30' });
    const outer = errorWithHeaders({ 'retry-after': value }, inner);

    expect(getRetryAfterMs(outer, now)).toBe(30_000);
  });

  it.each(EARLY_FOUR_DIGIT_YEARS)('keeps the explicit four-digit year of HTTP-date %s', (value, now) => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBeUndefined();
  });

  it.each(EARLY_FOUR_DIGIT_YEARS)('falls through to the cause chain after the HTTP-date %s', (value, now) => {
    const inner = errorWithHeaders({ 'retry-after': '30' });
    const outer = errorWithHeaders({ 'retry-after': value }, inner);

    expect(getRetryAfterMs(outer, now)).toBe(30_000);
  });

  it('keeps an RFC 850 two-digit year that is under 50 years ahead of the clock', () => {
    expect(
      getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Wednesday, 15-Sep-49 12:00:05 GMT' }), SEP_15_NOON_NOW),
    ).toBe(Date.parse('2049-09-15T12:00:05.000Z') - SEP_15_NOON_NOW);
  });

  it('keeps an RFC 850 leap second that lands exactly on the 50-year cutoff', () => {
    // 23:59:60 on 31 Dec 2049 is 2050-01-01T00:00:00Z, exactly 50 years after this clock.
    const now = Date.parse('2000-01-01T00:00:00.000Z');
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Friday, 31-Dec-49 23:59:60 GMT' }), now)).toBe(
      Date.parse('2050-01-01T00:00:00.000Z') - now,
    );
  });

  it('steps an RFC 850 leap second just beyond the 50-year cutoff back a century', () => {
    // One second earlier clock: the leap second is now past the cutoff, so `49` reads as 1949.
    const now = Date.parse('1999-12-31T23:59:59.000Z');
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Friday, 31-Dec-49 23:59:60 GMT' }), now)).toBeUndefined();
  });

  it('reads RFC 850 year 50 as 1950 rather than 2050', () => {
    expect(
      getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Friday, 01-Jan-50 00:00:00 GMT' }), SEP_15_NOON_NOW),
    ).toBeUndefined();
  });

  it.each([
    ['Tue, 15 Sep 2026 00:00:00 GMT', SEP_15_MIDNIGHT_NOW],
    ['Tuesday, 15-Sep-26 00:00:00 GMT', SEP_15_MIDNIGHT_NOW],
    ['Tue Sep 15 00:00:00 2026', SEP_15_MIDNIGHT_NOW],
    ['Tue, 15 Sep 2026 23:59:59 GMT', SEP_15_LATE_NOW],
  ])('parses HTTP-date %s at the edge of the time-of-day range', (value, now) => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBe(5_000);
  });

  it.each([
    ['Mon, 31 Aug 2026 23:59:60 GMT', AUG_31_2026_NOW],
    ['Monday, 31-Aug-26 23:59:60 GMT', AUG_31_2026_NOW],
    ['Mon Aug 31 23:59:60 2026', AUG_31_2026_NOW],
  ])('reads the leap second in HTTP-date %s as one second after 23:59:59', (value, now) => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), now)).toBe(5_000);
  });

  it('reads a midday leap second as the start of the next minute', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': 'Tue, 15 Sep 2026 12:00:60 GMT' }), SEP_15_2026_NOW)).toBe(
      65_000,
    );
  });

  it('matches header names case-insensitively', () => {
    expect(getRetryAfterMs(errorWithHeaders({ 'Retry-After': '5' }), NOW)).toBe(5_000);
  });

  it.each(['-3', '+3', '1.5', '-0.5', '1e3', '2027.'])('ignores malformed numeric Retry-After value %s', value => {
    expect(getRetryAfterMs(errorWithHeaders({ 'retry-after': value }), EARLY_NOW)).toBeUndefined();
  });

  it('continues through the cause chain after a malformed header', () => {
    const inner = errorWithHeaders({ 'retry-after': '5' });
    const outer = errorWithHeaders({ 'retry-after': '-3' }, inner);

    expect(getRetryAfterMs(outer, EARLY_NOW)).toBe(5_000);
  });

  it('continues through the cause chain when no header is present', () => {
    const inner = errorWithHeaders({ 'retry-after-ms': '250' });

    expect(getRetryAfterMs({ cause: inner }, NOW)).toBe(250);
  });

  it('returns undefined for cyclic cause chains', () => {
    const first: { cause?: unknown } = {};
    const second = { cause: first };
    first.cause = second;

    expect(getRetryAfterMs(first, NOW)).toBeUndefined();
  });
});

describe('clampDelayMs', () => {
  it.each([
    [5, 5],
    [0, 0],
    [-1, 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
  ])('clamps %s to %s', (value, expected) => {
    expect(clampDelayMs(value)).toBe(expected);
  });
});
