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
