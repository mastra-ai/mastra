---
'@mastra/core': patch
---

Fixed durable agents ignoring the deprecated per-call `toolPayloadProjection` option. Durable agents now resolve the tool payload transform the same way regular agents do: per-call, then agent-level, then Mastra-level.
