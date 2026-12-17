---
'@mastra/otel-bridge': patch
'@mastra/datadog': patch
---

Fixed agent and workflow runs going missing from Studio when live scorers run with the OpenTelemetry or Datadog bridge. A scorer run joined the trace of the run it scored, so thread and agent filters on a DuckDB observability store returned no traces. A scorer run is now its own trace, the same as without a bridge, and links back to the run it scored. In your OpenTelemetry or Datadog backend, scorer spans no longer nest under the request or agent span. Fixes [#33484](https://github.com/mastra-ai/mastra/issues/33484).
