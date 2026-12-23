import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { BucketLabels, Point } from './metrics-buckets';
import { bucketGrid, bucketPlan, gridIndex } from './metrics-buckets';

export type ActivityBucket = BucketLabels & {
  /** Uncached input tokens. */
  input: number;
  cacheRead: number;
  output: number;
  /** Estimated model cost, USD. */
  cost: number;
  completed: number;
  failed: number;
  /** failed / (completed + failed), 0 when there were no runs. */
  failureRate: number;
};

/** Tokens, cost and agent runs per chart bucket of the window the series cover, quiet buckets at zero. */
export function activityBuckets({ window, input, output, cacheRead, runs }: MetricsActivityData): ActivityBucket[] {
  const { stepHours } = bucketPlan(window.start, window.end);
  const buckets: ActivityBucket[] = bucketGrid(window.start, window.end, stepHours).map(b => ({
    ...b,
    input: 0,
    cacheRead: 0,
    output: 0,
    cost: 0,
    completed: 0,
    failed: 0,
    failureRate: 0,
  }));
  const indexOf = gridIndex(buckets, stepHours);
  const at = (p: Point) => {
    const i = indexOf(p);
    return i === undefined ? undefined : buckets[i];
  };

  const addTokens = (points: Point[], key: 'input' | 'output' | 'cacheRead') => {
    for (const p of points) {
      const b = at(p);
      if (!b) continue;
      b[key] += p.value;
      // Cache reads are part of the input tokens, so their cost is already counted there.
      if (key !== 'cacheRead') b.cost += p.estimatedCost ?? 0;
    }
  };
  for (const s of input.series) addTokens(s.points, 'input');
  for (const s of output.series) addTokens(s.points, 'output');
  for (const s of cacheRead.series) addTokens(s.points, 'cacheRead');

  for (const s of runs.series) {
    // Failed runs report status `error` or `failed`.
    const key = /error|fail/i.test(s.name) ? 'failed' : 'completed';
    for (const p of s.points) {
      const b = at(p);
      if (b) b[key] += p.value;
    }
  }

  for (const b of buckets) {
    // Total input includes cache reads: chart the uncached part as "Input" so the stack sums up.
    b.input = Math.max(b.input - b.cacheRead, 0);
    const runsInBucket = b.completed + b.failed;
    b.failureRate = runsInBucket > 0 ? b.failed / runsInBucket : 0;
  }
  return buckets;
}
