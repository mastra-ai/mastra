---
'@mastra/core': patch
'@mastra/observability': patch
'@mastra/otel-exporter': patch
---

Model-call spans now keep the accepted response's ordered reasoning, tool calls and provider-hosted tool results, and OpenTelemetry exports them as `reasoning` and `tool_call_response` parts in `gen_ai.output.messages`. Hosted results delivered by a later model call are attributed once to the delivering inference even when the provider omits `providerExecuted`, and responses rejected by output processors are excluded.
