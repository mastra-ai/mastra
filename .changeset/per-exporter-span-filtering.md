---
'@mastra/observability': minor
---

Send a different slice of each trace to each exporter

Exporter configs now accept `excludeSpanTypes` and `spanFilter`, so one destination can receive a filtered view of a run while another keeps the full trace. Filtering no longer leaves the destination with a broken tree: a span whose parent was dropped there is attached to the closest ancestor that destination kept, and if the whole parent chain was dropped the span starts the trace at that exporter. When a filter drops a span's end after its start was already stored, the exporter closes the span instead of leaving it open forever.

```ts
const observability = new Observability({
  exporters: [
    new MastraStorageExporter(), // full trace
    new LangfuseExporter({ excludeSpanTypes: [SpanType.MODEL_CHUNK] }), // cheaper view of the same run
  ],
});
```

The instance-level `spanFilter` is tree-safe now as well: children of a span it rejects attach to the closest exported ancestor instead of pointing at a span no destination received, and an end it rejects after the start was exported closes that span (exporters receive the new `span_filtered` lifecycle signal). This fixes both #33302 and #29693.
