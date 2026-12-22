---
'@mastra/core': patch
'@mastra/server': patch
---

Fixed thread subscriptions staying open on the server when the client disconnected while the thread's history was still loading. They now close right away, and runs on the thread keep going.

`agent.subscribeToThread()` also accepts an `abortSignal` to end a subscription, including while it is still loading history:

```ts
const controller = new AbortController();
const subscription = await agent.subscribeToThread({
  threadId: 'thread-1',
  resourceId: 'user-1',
  withInitialHistory: true,
  abortSignal: controller.signal,
});
```
