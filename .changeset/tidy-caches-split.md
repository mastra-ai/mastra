---
'@mastra/core': patch
---

Fixed durable agents dropping `cacheCreationInputTokens5m` and `cacheCreationInputTokens1h` from a run's total usage. The finish chunk, the stream's `usage` and `runHooks` `totalUsage` now include the split of cache writes by TTL, as they do for agents that don't run durably.
