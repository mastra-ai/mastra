---
'@mastra/core': patch
---

Added an optional `onSpanRebuilt` hook to `ObservabilityExporter`. Observability calls it when a span is rebuilt from a snapshot, so exporters that track span parents in memory can attach the spans started in this process to a parent that started in another one.
