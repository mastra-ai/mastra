---
'@mastra/core': patch
---

Fixed `sendMessage`/`sendSignal` with a `runId` delivering into whichever run is active on the thread. When a different run of the same agent is active, or wins the thread while the signal is waking it, a signal pinned to another run now resolves `{ action: 'discard' }` instead of joining that run. On an idle thread a pinned signal still follows `ifIdle` (default `wake`).

If you passed a `runId` only to reach the thread, drop it to target whatever run is active:

```ts
// Before: runId pointed at an earlier run but landed in the active one
agent.sendMessage('follow-up', { resourceId, threadId, runId: earlierRunId });

// After: target the thread
agent.sendMessage('follow-up', { resourceId, threadId });
```
