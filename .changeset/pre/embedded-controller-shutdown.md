---
'@mastra/code-sdk': minor
---

Added `shutdown()` to the result of `createMastraCode()` (also exported as `bootLocalAgentController()`), `mountAgentControllerOnMastra()` and `createMastraCodeAgentController()`. It releases everything Mastra Code opened: background work (notification delivery, scheduled messages, plugin signals, GitHub PR polling), live sessions and their thread locks, MCP connections, workspaces and their language servers, and the storage, local tracing and vector store connections. A process that creates Mastra Code more than once no longer piles up Postgres connections until the server refuses new clients ([#33927](https://github.com/mastra-ai/mastra/issues/33927)). Storage, a vector store, a pubsub, a plugin manager or a Mastra you pass in stays open, and new sessions are refused once shutdown starts. When `mountAgentControllerOnMastra()` builds the Mastra, `shutdown()` shuts that Mastra down too, unless you passed in storage or a pubsub: then it stops that Mastra's workers and workspaces and leaves yours open; when you pass in `mastra`, its workers and workspaces stay yours to shut down.

```typescript
const code = await createMastraCode();
try {
  // ...use code.session
} finally {
  await code.shutdown();
}
```

Also fixed: `mastracode prune` now closes the Postgres vector store's connection pool, and a LibSQL vector store you pass in through `vector` is no longer closed by Mastra Code.
