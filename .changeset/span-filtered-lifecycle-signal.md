---
'@mastra/core': minor
---

Add the `span_filtered` lifecycle signal for exporters

`ObservabilityEvents` gains an optional `onSpanFilteredEvent`, called when a filter drops a span's end after its start reached exporters. An exporter that stored the start closes the span it opened; end-only destinations can ignore it. Spans rebuilt from storage also keep the start's export state, so a resumed span is not re-filtered or closed twice.
