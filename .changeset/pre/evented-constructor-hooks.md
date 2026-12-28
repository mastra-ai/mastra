---
'@mastra/core': patch
---

Fixed `beforeToolCall` and `afterToolCall` hooks passed to `new Agent()` being skipped when a durable agent's tool ran in a different process from the one that started the run.
