import type { MetricsScoresData } from '@mastra/react/hooks/metrics';
import type { BucketLabels } from './metrics-buckets';
import { bucketGrid, gridIndex, intervalHours } from './metrics-buckets';

/** A scorer with results in the range, and its mean score over the range. */
export type ScorerAverage = { scorerId: string; name: string; average: number };

/** One bucket of average scores, keyed by scorer id; a bucket without results has no value. */
export type ScoresBucket = BucketLabels & { [scorerId: string]: number | string | undefined };

export type MetricsScores = { scorers: ScorerAverage[]; buckets: ScoresBucket[] };

/** Each scorer's average over the range, and per bucket of the API's own interval. */
export function metricsScores({ window, interval, scorers }: MetricsScoresData): MetricsScores {
  const stepHours = intervalHours(interval);
  const buckets: ScoresBucket[] = bucketGrid(window.start, window.end, stepHours);
  const indexOf = gridIndex(buckets, stepHours);
  for (const { scorerId, timeSeries } of scorers) {
    for (const s of timeSeries.series) {
      for (const p of s.points) {
        const bucket = buckets[indexOf(p) ?? -1];
        if (bucket) bucket[scorerId] = p.value;
      }
    }
  }
  return {
    scorers: scorers.map(({ scorerId, name, aggregate }) => ({ scorerId, name, average: aggregate.value ?? 0 })),
    buckets,
  };
}
