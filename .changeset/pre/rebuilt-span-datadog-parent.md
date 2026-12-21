---
'@mastra/datadog': patch
---

Fixed spans created under a span rebuilt from another process never reaching Datadog. They now show under the span the other process sent, in one trace.
