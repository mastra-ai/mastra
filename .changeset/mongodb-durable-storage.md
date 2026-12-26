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

Workflow step guards and working memory updates from several servers work on every deployment. A standalone MongoDB server has no transactions and keeps its current behavior for the rest.

**When you upgrade**

- Use `@mastra/core` 1.90 or later.
- Upgrade all servers that share the database together, and stop the old servers before the new ones take traffic. Evented agents now store new runs with version 2, which an older version can't read. If you can't stop the old servers first, set `durable.storageVersion: 1` on `Mastra`, and remove it once every server is upgraded. That option covers runs only: until then, an older server doesn't see pending signals, and an old and a new server can both run a turn on the same thread.
- If you set `disableInit: true`, call `storage.init()` again. Evented agents start to use version 2, and `init()` creates its indexes.
- In a `MastraCompositeStore` with `disableInit: true`, name the replica set in the connection string, for example `mongodb://host/?replicaSet=rs0`. Workflows that set `storageVersion: 2` need it there.
