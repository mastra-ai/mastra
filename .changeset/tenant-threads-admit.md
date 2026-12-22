---
'@mastra/core': patch
---

Added a `requestContext` option to `abortThreadStream()`. Pass it when the agent's `memory` is a function that reads the request context, so that a server can stop a run on another server:

```typescript
agent.abortThreadStream({
  resourceId: 'user-1',
  threadId: 'thread-1',
  requestContext,
})
```
