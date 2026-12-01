---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added queued signals to memory storage. A queued signal waits for the thread's current run to end instead of being taken by that run.

```ts
await memory.enqueuePendingSignal({ message, queued: true });
```

When the thread has no run, the signal is stored as pending right away. When the current run closes, or a different run replaces it, its queued signals become pending for the next run. Every adapter that supports pending signals supports queued signals; in-memory, PostgreSQL and LibSQL do.
