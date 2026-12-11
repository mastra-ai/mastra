---
'@mastra/core': patch
---

Fixed background task retries after a worker crash. A task with no retries left no longer runs again when another worker picks up its dispatch; it fails, the same as when stale-task recovery finds it. Retries are now counted from the task itself, so a dispatch that was turned away while the crashed worker's lease was still live no longer uses up a retry, and a task handed back by a clean shutdown keeps its retries.

If the worker that lost the lease is still running the task when another worker fails it, that run is now stopped at its next lease renewal and publishes no further output.
