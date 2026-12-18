---
'@mastra/observability': patch
---

Fixed orphaned child spans when `spanFilter` or a span output processor drops a span in the middle of a trace. The children now attach to the nearest exported ancestor. Before, they pointed to a span that exporters never received. With a bridge, spans from other instrumentation that run inside a dropped span, such as an HTTP call recorded by OpenTelemetry, attach to that ancestor too. Token usage from internal model calls is no longer lost when it was added to a span that is never exported. See #29693.
