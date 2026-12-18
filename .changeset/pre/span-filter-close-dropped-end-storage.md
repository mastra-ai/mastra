---
'@mastra/observability': minor
---

Fixed spans that stayed open in storage when `spanFilter` kept the start of a span and dropped its end. Studio showed these spans as running. With the `realtime` and `batch-with-updates` storage strategies, the span now gets its end time. Stores that use the `event-sourced` strategy, such as DuckDB, are not changed. See #29693.

Exporters built on `TrackingExporter` can add the optional `_closeFilteredSpan` method to close such a span in their platform.
