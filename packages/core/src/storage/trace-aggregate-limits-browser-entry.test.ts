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
  TRACE_AGGREGATE_MAX_ROWS: number;
  countTraceAggregateBuckets: (fromMs: number, toMs: number, interval: string) => number;
};

/** The groups Studio asks for over a window, as `@mastra/playground-ui`'s dashboard requests compute them. */
function studioLimit(limits: Limits, timeRange: { from: string; to: string }, interval: string): number {
  const buckets = limits.countTraceAggregateBuckets(Date.parse(timeRange.from), Date.parse(timeRange.to), interval);
  return Math.max(
    1,
    Math.min(limits.TRACE_AGGREGATE_DEFAULT_LIMIT, Math.floor(limits.TRACE_AGGREGATE_MAX_ROWS / buckets)),
  );
}

// Studio imports this entry in the browser to size bucketed dashboard queries under the server's row cap.
describe(`${specifier} build output`, () => {
  it('resolves through the package exports for import and require', () => {
    expect(fileURLToPath(import.meta.resolve(specifier))).toBe(path.join(distDir, 'storage/trace-aggregate-limits.js'));
    expect(require.resolve(specifier)).toBe(path.join(distDir, 'storage/trace-aggregate-limits.cjs'));
  });

  it('sizes requests in a browser that the storage planner accepts, up to its row cap', async () => {
    const limits = loadInBrowserLikeContext(require.resolve(specifier)) as Limits;
    const { parseTraceAggregateRequest, planTraceAggregate } = await import(
      import.meta.resolve('@mastra/core/storage')
    );
    const plan = (request: object) => planTraceAggregate(parseTraceAggregateRequest(request));
    const rowCapIssue = expect.objectContaining({ issues: [expect.objectContaining({ code: 'too_many_rows' })] });

    // Windows that don't start on a bucket boundary touch one bucket more than their length.
    const cases = [
      // 289 buckets: the row cap lowers the limit.
      { timeRange: { from: '2026-08-01T10:32:00Z', to: '2026-08-02T10:32:00Z' }, interval: '5m', limit: 34 },
      // 366 buckets over the widest window the server accepts.
      { timeRange: { from: '2025-08-01T10:32:00Z', to: '2026-08-01T10:32:00Z' }, interval: '1d', limit: 27 },
      // 25 buckets: the default limit fits.
      { timeRange: { from: '2026-08-01T10:32:00Z', to: '2026-08-02T10:32:00Z' }, interval: '1h', limit: 100 },
    ];
    for (const { timeRange, interval, limit } of cases) {
      expect(studioLimit(limits, timeRange, interval)).toBe(limit);
      expect(plan({ timeRange, interval, measures: ['count'], limit }).limit).toBe(limit);
    }
    for (const { timeRange, interval, limit } of cases.slice(0, 2)) {
      expect(() => plan({ timeRange, interval, measures: ['count'], limit: limit + 1 })).toThrow(rowCapIssue);
    }
  });
});
