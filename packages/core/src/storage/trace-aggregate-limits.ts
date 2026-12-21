/**
 * Intervals and caps of `aggregateTraces()` requests, and the bucket count the planner checks them
 * against. Browser apps import this file through `@mastra/core/storage/trace-aggregate-limits` to
 * size their requests, so it must stay free of imports.
 */

export const TRACE_AGGREGATE_INTERVALS = ['1m', '5m', '15m', '1h', '1d'] as const;
export const TRACE_AGGREGATE_DEFAULT_LIMIT = 100;
export const TRACE_AGGREGATE_MAX_LIMIT = 1000;
export const TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS = 365;
export const TRACE_AGGREGATE_MAX_BUCKETS = 1000;

/** Upper bound on `limit × bucket count` when `interval` is present. */
export const TRACE_AGGREGATE_MAX_ROWS = 10_000;

export const TRACE_AGGREGATE_INTERVAL_MS: Record<(typeof TRACE_AGGREGATE_INTERVALS)[number], number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

/**
 * Number of UTC-aligned buckets a `[from, to)` range touches. A range that does not
 * start on a bucket boundary touches one more bucket than `(to - from) / interval`.
 */
export function countTraceAggregateBuckets(
  fromMs: number,
  toMs: number,
  interval: (typeof TRACE_AGGREGATE_INTERVALS)[number],
): number {
  const intervalMs = TRACE_AGGREGATE_INTERVAL_MS[interval];
  return Math.floor((toMs - 1) / intervalMs) - Math.floor(fromMs / intervalMs) + 1;
}
