---
'@mastra/mongodb': minor
---

Added durable agents and workflows across several servers that share one MongoDB database. On a replica set or sharded cluster:

- A thread has one active run at a time, and another server can take it over after a crash. This needs `@mastra/core` 1.92.0 or later.
- A signal sent to a running evented agent reaches it on any server.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default.

```ts
const workflow = createWorkflow({
  id: 'import-orders',
  inputSchema,
  outputSchema,
  options: { storageVersion: 2 },
});
```

On every deployment, working memory updates from several servers are merged.

The servers also need to share a PubSub backend and a server cache. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#configuration).

**Upgrading**

- Requires `@mastra/core` 1.90.0 or later.
- Stop all old servers that share the database before the new ones take traffic.
- If you set `disableInit: true`, run `init()` before the new servers start.
- In a `MastraCompositeStore` with `disableInit: true`, name the replica set in the connection string, for example `mongodb://host/?replicaSet=rs0`.
