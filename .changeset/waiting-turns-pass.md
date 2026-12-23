---
'@mastra/core': patch
---

Fixed a waiting `stream()` call on a durable agent not starting until someone answered the current run's approval. It now starts as soon as the current run pauses. This applies to [durable agents on shared storage](https://mastra.ai/docs/signals/running-across-processes#durable-agents-on-shared-storage).
