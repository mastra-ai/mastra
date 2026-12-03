---
'@mastra/core': patch
---

Agents with four or more state processors now read the memory thread once per model step and save all changed state signal tracking in one write before the model request, instead of one read per processor and one thread save per changed signal. Signals are still streamed one by one, in the same order. Agents with fewer state processors save as before.

The write goes through a new `updateThreadMetadata` method on memory classes. It merges the tracking into the thread's latest metadata, so metadata written by something else during the step is kept, and the thread's `updatedAt` changes once per step. The default reads the thread and saves it through the memory's own `saveThread`, so memories that keep threads behind an API get the tracking where their threads live. Memory classes whose threads live in their storage can override it with the storage's update.

```ts
await memory.updateThreadMetadata({
  threadId,
  update: latest => ({ myKey: { ...(latest.metadata?.myKey as object), seen: true } }),
});
```
