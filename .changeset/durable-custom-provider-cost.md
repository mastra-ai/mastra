---
'@mastra/core': patch
---

Fixed durable agent runs dropping the cost that a custom provider reports for a model call. The cost in `providerMetadata.<provider>.cost` now reaches metrics and traces, as it does for a regular agent run.
