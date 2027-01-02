---
'@mastra/core': patch
---

Fixed `run.observeStream().cancel()` rejecting with a `TypeError` while a workflow started with `run.start()` is executing.
