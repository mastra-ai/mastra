---
'@mastra/core': minor
---

Added `getSignalRuns()` to memory storage: the signal run of many threads in one call, by thread id. A host that lists sessions can tell which of them have a run going without one read per thread. Every adapter that implements `getSignalRun()` supports it, and stores with a batch read answer it in one query.

```ts
const memory = await mastra.getStorage().getStore('memory');
const runs = await memory.getSignalRuns({ threadIds: ['thread-1', 'thread-2'] });
runs.get('thread-1'); // the run that holds thread-1, or undefined
```
