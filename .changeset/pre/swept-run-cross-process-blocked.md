---
'@mastra/core': patch
---

Fixed messages sent from another process throwing an error when the thread is still held by a suspended run that was released from memory. They now return `{ action: 'blocked', reason: 'thread-blocked', runId }`, the same as a message sent from the process that owns the thread, so you can handle both cases the same way and retry later.
