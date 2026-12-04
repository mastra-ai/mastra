---
'@mastra/core': patch
---

Added a browser-safe `@mastra/core/storage/trace-aggregate-limits` import for the trace aggregate intervals, caps and bucket count. Browser apps can now size `aggregateTraces()` requests to fit the server's limits without bundling server-only code.

```ts
import {
  countTraceAggregateBuckets,
  TRACE_AGGREGATE_DEFAULT_LIMIT,
  TRACE_AGGREGATE_MAX_ROWS,
} from '@mastra/core/storage/trace-aggregate-limits';

const buckets = countTraceAggregateBuckets(from.getTime(), to.getTime(), '1h');
const limit = Math.min(TRACE_AGGREGATE_DEFAULT_LIMIT, Math.floor(TRACE_AGGREGATE_MAX_ROWS / buckets));
```

The same names are still exported from `@mastra/core/storage`.
