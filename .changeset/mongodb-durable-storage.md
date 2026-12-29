---
'@mastra/mongodb': minor
---

Added durable agents and workflows across several servers that share one MongoDB database. On a replica set or sharded cluster:

- A thread has one active run at a time, and another server can take it over after a crash.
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

On every deployment, an evented step that's delivered twice no longer saves its result twice, and working memory updates from several servers are merged.

**Upgrading**

- Upgrade all servers that share the database together: stop the old servers before the new ones take traffic. An older version can't read the runs that evented agents now store, doesn't see stored signals, and can run a turn on the same thread as a new server. `durable.storageVersion: 1` only keeps new runs readable by old servers. It doesn't make it safe to run both versions together.
- Requires `@mastra/core` 1.90.0 or later. MongoDB decides which run has a thread from `@mastra/core` 1.92.0 on.
- The servers also need to share a PubSub backend and a server cache. See [running across processes](https://mastra.ai/docs/signals/running-across-processes#configuration).
- If you set `disableInit: true`, run `init()` before the new servers start. It creates the indexes for storage version 2.
- In a `MastraCompositeStore` with `disableInit: true`, name the replica set in the connection string, for example `mongodb://host/?replicaSet=rs0`. Workflows with `storageVersion: 2` need it.
