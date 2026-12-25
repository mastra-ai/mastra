---
'@mastra/mongodb': minor
---

Added support for durable agents and workflows that run on several servers. `MongoDBStore` on a replica set or sharded cluster now supports:

- **Pending signals**: a message sent to a running agent reaches it on any server.
- **One run per thread**: durable agents hold their thread in MongoDB, so a new server can take over after a crash.
- **Storage version 2**: a workflow run saves only what changed at each step, and no longer has to fit in one 16 MiB document.

```ts
const workflow = createWorkflow({
  id: 'import-orders',
  inputSchema,
  outputSchema,
  options: { storageVersion: 2 },
});
```

Workflow step guards and working memory updates from several servers work on every deployment. A standalone MongoDB server has no transactions and keeps its current behavior for the rest. This version needs `@mastra/core` 1.90 or later. Replace every server when you upgrade, because an older one doesn't see pending signals or runs stored with version 2.
