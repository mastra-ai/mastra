/**
 * How the Metrics charts bucket a window. The observability API answers in 1h or 1d buckets; bar
 * charts merge them into ~24-30 bars per range (24h 1h, 3d 3h, 7d 6h, 14d 12h, 30d 1d) so the
 * bars stay readable.
 */
export type ApiInterval = '1h' | '1d';

export type BucketPlan = {
  /** The interval the API is asked for. */
  interval: ApiInterval;
  /** Hours per chart bucket: a multiple of the API interval. */
  stepHours: number;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A little slack so a preset's window (e.g. "last 7 days" ending now) still picks its plan. */
const SLACK = HOUR;

export function bucketPlan(start: Date, end: Date): BucketPlan {
  const span = end.getTime() - start.getTime();
  if (span <= DAY + SLACK) return { interval: '1h', stepHours: 1 };
  if (span <= 3 * DAY + SLACK) return { interval: '1h', stepHours: 3 };
  if (span <= 7 * DAY + SLACK) return { interval: '1h', stepHours: 6 };
  if (span <= 14 * DAY + SLACK) return { interval: '1h', stepHours: 12 };
  return { interval: '1d', stepHours: 24 };
}

/** Hours per bucket of the API's own interval: the latency and scores charts keep these. */
export const intervalHours = (interval: ApiInterval) => (interval === '1h' ? 1 : 24);
