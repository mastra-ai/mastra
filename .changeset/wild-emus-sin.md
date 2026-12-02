---
'@mastra/core': patch
---

Fixed a race when resuming a durable agent run on a thread. The resume now registers the run on the thread before it starts executing, so output a worker in another process produces right away is no longer published before the thread knows about the resumed run. A resumed run also takes over the thread lease under its own claim before it starts.
