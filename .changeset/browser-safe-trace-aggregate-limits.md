---
'@mastra/core': patch
---

Added a browser-safe `@mastra/core/storage/trace-aggregate-limits` import for the trace aggregate intervals, caps and bucket count. Browser apps can now size `aggregateTraces()` requests to fit the server's limits without bundling server-only code.

```ts
import {
  countTraceAggregateBuckets,
  TRACE_AGGREGATE_DEFAULT_LIMIT,
  TRACE_AGGREGATE_INTERVAL_MS,
  TRACE_AGGREGATE_INTERVALS,
  TRACE_AGGREGATE_MAX_BUCKETS,
  TRACE_AGGREGATE_MAX_ROWS,
  TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS,
} from '@mastra/core/storage/trace-aggregate-limits';

const fromMs = from.getTime();
const toMs = to.getTime();
if (toMs - fromMs > TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS * TRACE_AGGREGATE_INTERVAL_MS['1d']) {
  throw new Error(`Windows are limited to ${TRACE_AGGREGATE_MAX_TIME_RANGE_DAYS} days`);
}
// The finest interval under the bucket cap. '1d' fits every window up to the limit above.
const interval =
  TRACE_AGGREGATE_INTERVALS.find(
    interval => countTraceAggregateBuckets(fromMs, toMs, interval) <= TRACE_AGGREGATE_MAX_BUCKETS,
  ) ?? '1d';
// The most groups that keep `limit × buckets` under the row cap.
const limit = Math.min(
  TRACE_AGGREGATE_DEFAULT_LIMIT,
  Math.floor(TRACE_AGGREGATE_MAX_ROWS / countTraceAggregateBuckets(fromMs, toMs, interval)),
);
```

The same names are still exported from `@mastra/core/storage`.
