/**
 * Time buckets for the Metrics charts. The observability API answers in 1h or 1d buckets; bar
 * charts merge them into ~24-30 bars per range (24h 1h, 3d 3h, 7d 6h, 14d 12h, 30d 1d) so the
 * bars stay readable. Sums merge exactly. Latency percentiles can't be merged, so the latency
 * chart keeps the API's own buckets (a line stays readable with more points).
 */
import type { BucketLabels } from './bucket-labels';
import { bucketLabels, isMultiDay } from './bucket-labels';

export type { BucketLabels };
export type { ApiInterval, BucketPlan } from '@mastra/react/hooks/metrics';
// The data hooks in `@mastra/react` pick the API interval the same way the charts bucket it.
export { bucketPlan, intervalHours } from '@mastra/react/hooks/metrics';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * The start of the bucket holding `ms`. Sub-day buckets are whole local hours, step-aligned from
 * local midnight. Daily buckets are UTC days, because the API's `1d` buckets start at UTC
 * midnight and can't be re-cut into local days.
 */
export function bucketStart(ms: number, stepHours: number) {
  if (stepHours >= 24) return Math.floor(ms / DAY) * DAY;
  const d = new Date(ms);
  const hour = Math.floor(d.getHours() / stepHours) * stepHours;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime();
}

/** The next bucket's start. Sub-day buckets step in local time so a DST change doesn't drift the grid. */
export function nextBucket(ms: number, stepHours: number) {
  if (stepHours >= 24) return bucketStart(ms, stepHours) + DAY;
  const d = new Date(ms);
  return bucketStart(
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + stepHours).getTime(),
    stepHours,
  );
}

/** Every bucket in the window, so quiet periods show as zero instead of disappearing. */
export function bucketGrid(start: Date, end: Date, stepHours: number): BucketLabels[] {
  const multiDay = isMultiDay(start, end);
  const out: BucketLabels[] = [];
  for (let ts = bucketStart(start.getTime(), stepHours); ts <= end.getTime(); ts = nextBucket(ts, stepHours)) {
    out.push(bucketLabels(ts, stepHours, multiDay));
  }
  return out;
}

export type Point = { timestamp: string | Date; value: number; estimatedCost?: number | null };

/** Index of a grid by bucket start, for adding API points into their bucket. */
export function gridIndex(grid: BucketLabels[], stepHours: number) {
  const index = new Map(grid.map((b, i) => [b.ts, i]));
  return (point: Point) => index.get(bucketStart(new Date(point.timestamp).getTime(), stepHours));
}

/** The window a bucket covers, for drilling into its traces. */
export function bucketWindow(ts: number, stepHours: number) {
  return { from: new Date(ts), to: new Date(nextBucket(ts, stepHours)) };
}

/**
 * The time a run of buckets covers, e.g. dragged across on a chart: from the start of the first
 * (`first`) to the end of the last (starting at `last`), kept inside `window`, which the edge
 * buckets can stick out of.
 */
export function bucketsWindow(first: number, last: number, stepHours: number, window: { start: Date; end: Date }) {
  return {
    from: new Date(Math.max(first, window.start.getTime())),
    to: new Date(Math.min(nextBucket(last, stepHours), window.end.getTime())),
  };
}
