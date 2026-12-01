---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added queued signals to memory storage. A queued signal waits for the thread's current run to end instead of being taken by that run.

```ts
const memory = await storage.getStore('memory');
await memory?.enqueuePendingSignal({ message, queued: true });
```

When the thread has no run, the signal is stored as pending right away. When the current run closes, or a different run replaces it, its queued signals become pending for the next run. Adapters report support with `supportsQueuedSignals`; in-memory, PostgreSQL and LibSQL support it.
