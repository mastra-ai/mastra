---
'@mastra/core': patch
---

Fixed durable agents whose `memory` is a function so they run one turn at a time on a thread across servers, as agents with a `Memory` instance already do. Mastra calls the function with the request context of each call, so signals, resumed approvals and subscriptions from any server find the thread's run.

`abortThreadStream()` now accepts an optional `requestContext`, so a server that never saw the run can stop it when the memory function reads the context:

```typescript
agent.abortThreadStream({
  resourceId: 'user-1',
  threadId: 'thread-1',
  requestContext,
})
```
