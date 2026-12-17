---
'@mastra/core': patch
---

Fixed thread watchers missing runs resumed with `resumeGenerate()` on regular agents. `subscribeToThread()` now streams a run resumed with `resumeGenerate()`, `approveToolCallGenerate()` or `declineToolCallGenerate()`, as it already did for `resumeStream()` and for durable agents.

```ts
const subscription = await agent.subscribeToThread({ threadId, resourceId });

const result = await agent.generate('Transfer 42.', { memory: { thread: threadId, resource: resourceId } });
await agent.approveToolCallGenerate({ runId: result.runId, toolCallId });
// The subscription now receives the resumed run's chunks
```
