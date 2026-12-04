import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadInBrowserLikeContext } from './browser-entry.test-utils';

const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const specifier = '@mastra/core/storage/trace-aggregate-limits';
// Node resolves the package's own name through its `exports` map, so these paths come from
// `package.json` exactly as a consumer would get them, not from hardcoded `dist` paths.
const require = createRequire(import.meta.url);

type Limits = {
  TRACE_AGGREGATE_DEFAULT_LIMIT: number;
  TRACE_AGGREGATE_INTERVALS: readonly string[];
  TRACE_AGGREGATE_INTERVAL_MS: Record<string, number>;
  TRACE_AGGREGATE_MAX_BUCKETS: number;
  TRACE_AGGREGATE_MAX_ROWS: number;
  TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS: number;
  countTraceAggregateBuckets: (fromMs: number, toMs: number, interval: string) => number;
};

/**
 * The recipe in the release note: reject a window longer than the server takes, then pick the finest
 * interval under the bucket cap and the most groups that keep `limit × buckets` under the row cap.
 */
function sizeRequest(limits: Limits, timeRange: { from: string; to: string }) {
  const fromMs = Date.parse(timeRange.from);
  const toMs = Date.parse(timeRange.to);
  if (toMs - fromMs > limits.TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS * limits.TRACE_AGGREGATE_INTERVAL_MS['1d']!) {
    throw new Error(`Windows are limited to ${limits.TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS} days`);
  }
  const interval =
    limits.TRACE_AGGREGATE_INTERVALS.find(
      interval => limits.countTraceAggregateBuckets(fromMs, toMs, interval) <= limits.TRACE_AGGREGATE_MAX_BUCKETS,
    ) ?? '1d';
  const limit = Math.min(
    limits.TRACE_AGGREGATE_DEFAULT_LIMIT,
    Math.floor(limits.TRACE_AGGREGATE_MAX_ROWS / limits.countTraceAggregateBuckets(fromMs, toMs, interval)),
  );
  return { interval, limit };
}

// Studio imports this entry in the browser to size bucketed dashboard queries under the server's row cap.
describe(`${specifier} build output`, () => {
  it('resolves through the package exports for import and require', () => {
    expect(fileURLToPath(import.meta.resolve(specifier))).toBe(path.join(distDir, 'storage/trace-aggregate-limits.js'));
    expect(require.resolve(specifier)).toBe(path.join(distDir, 'storage/trace-aggregate-limits.cjs'));
  });

  it('sizes requests in a browser that the storage planner accepts, up to its bucket and row caps', async () => {
    const limits = loadInBrowserLikeContext(require.resolve(specifier)) as Limits;
    const { parseTraceAggregateRequest, planTraceAggregate } = await import(
      import.meta.resolve('@mastra/core/storage')
    );
    const plan = (request: object) => planTraceAggregate(parseTraceAggregateRequest(request));
    const issue = (fields: object) => expect.objectContaining({ issues: [expect.objectContaining(fields)] });

    // Windows that don't start on a bucket boundary touch one bucket more than their length.
    const cases = [
      // 720 one-minute buckets: the finest interval fits, and the row cap lowers the limit.
      { timeRange: { from: '2026-08-01T10:32:00Z', to: '2026-08-01T22:32:00Z' }, interval: '1m', limit: 13 },
      // 1440 one-minute buckets are over the bucket cap, 289 five-minute ones fit.
      { timeRange: { from: '2026-08-01T10:32:00Z', to: '2026-08-02T10:32:00Z' }, interval: '5m', limit: 34 },
      // 45 days: 1081 hourly buckets are over the bucket cap, 46 daily ones fit under the default limit.
      { timeRange: { from: '2026-08-01T10:32:00Z', to: '2026-09-15T10:32:00Z' }, interval: '1d', limit: 100 },
      // 366 daily buckets over the widest window the server accepts.
      { timeRange: { from: '2025-08-01T10:32:00Z', to: '2026-08-01T10:32:00Z' }, interval: '1d', limit: 27 },
    ];
    for (const { timeRange, interval, limit } of cases) {
      expect(sizeRequest(limits, timeRange)).toEqual({ interval, limit });
      expect(plan({ timeRange, interval, measures: ['count'], limit })).toMatchObject({ interval, limit });
      if (limit < limits.TRACE_AGGREGATE_DEFAULT_LIMIT) {
        expect(() => plan({ timeRange, interval, measures: ['count'], limit: limit + 1 })).toThrow(
          issue({ code: 'too_many_rows' }),
        );
      }
    }

    // Sizing the limit alone isn't enough: 45 days at '1h' is over the bucket cap whatever the limit.
    expect(() => plan({ timeRange: cases[2]!.timeRange, interval: '1h', measures: ['count'], limit: 9 })).toThrow(
      issue({ code: 'too_many_buckets', path: ['interval'] }),
    );

    // A window one minute longer than the server takes is rejected on both sides.
    const tooLong = { from: '2025-08-01T10:31:00Z', to: '2026-08-01T10:32:00Z' };
    expect(() => sizeRequest(limits, tooLong)).toThrow('Windows are limited to 365 days');
    expect(() => plan({ timeRange: tooLong, interval: '1d', measures: ['count'] })).toThrow(
      issue({ code: 'invalid_request', path: ['timeRange'] }),
    );
  });
});
