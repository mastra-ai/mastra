---
'@mastra/core': patch
---

Added `processorId` to the AgentController `error` event. When `finishReason` is `'tripwire'`, it names the processor that stopped the run.

```ts
session.subscribe(event => {
  if (event.type === 'error' && event.finishReason === 'tripwire') {
    console.log(`Stopped by ${event.processorId}`);
  }
});
```
