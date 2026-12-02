---
'@mastra/core': patch
---

The message a failed run saves to thread history now carries the run's id in `metadata.runId`, also when the error part is added to a reply that was partly written. A subscriber that reopens a thread receives the history and, again, the failed run's error chunk tagged with the same run id, so it can show that failure once:

```ts
const saved = history.find(
  message => message.content.metadata?.runId === chunk.runId && message.content.parts.some(part => part.type === 'error'),
);
```
