import type { MetricsLatencyData } from '@mastra/react/hooks/metrics';
import type { BucketLabels } from './metrics-buckets';
import { bucketGrid, gridIndex, intervalHours } from './metrics-buckets';

export type LatencyPercentile = 'p50' | 'p95' | 'p99';

/** A bucket without runs has no percentile: the line skips it instead of dropping to zero. */
export type LatencyBucket = BucketLabels & Partial<Record<LatencyPercentile, number>>;

const PERCENTILES: Record<number, LatencyPercentile> = { 0.5: 'p50', 0.95: 'p95', 0.99: 'p99' };

/** P50, P95 and P99 per bucket of the API's own interval (percentiles can't be merged across buckets). */
export function latencyBuckets({ window, interval, percentiles }: MetricsLatencyData): LatencyBucket[] {
  const stepHours = intervalHours(interval);
  const buckets: LatencyBucket[] = bucketGrid(window.start, window.end, stepHours);
  const indexOf = gridIndex(buckets, stepHours);
  for (const s of percentiles.series) {
    const key = PERCENTILES[s.percentile];
    if (!key) continue;
    for (const p of s.points) {
      const bucket = buckets[indexOf(p) ?? -1];
      if (bucket) bucket[key] = Math.round(p.value);
    }
  }
  return buckets;
}
