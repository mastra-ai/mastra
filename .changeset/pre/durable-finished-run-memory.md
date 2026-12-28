---
'@mastra/core': patch
---

Reduced the memory durable agents hold after a run finishes. The run's output and its last model step are now released right away instead of after `cleanupTimeoutMs`. Calling `observe()` on a finished run still replays it.
