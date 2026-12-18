---
'@mastra/core': minor
---

Added the optional `onSpanFilteredEvent` hook for observability exporters. Mastra calls it when a span ends and its end is not exported, after its start was exported. A custom exporter that opens a span on its start event can use the hook to close that span.

```ts
class MyExporter extends BaseExporter {
  async onSpanFilteredEvent(event: SpanFilteredEvent) {
    this.openSpans.get(event.spanId)?.end(event.endTime);
  }
}
```
