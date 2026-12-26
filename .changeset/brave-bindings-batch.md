---
'@mastra/cloudflare-d1': minor
---

Added durable workflow and signal storage to `D1Store` when it uses the Workers binding. Several Workers can now safely write to the same thread or run.

- Evented workflows can use D1 as their store, and a repeated step delivery no longer runs a finished step again.
- Workflows can set `storageVersion: 2`, which stores each step result in its own row.
- Signals sent to a running agent are stored with the thread.
- Working memory and thread metadata written at the same time are merged.
- Threads can be cloned, and messages can be listed by resource.

```ts
const mastra = new Mastra({
  storage: new D1Store({ id: 'd1-storage', binding: env.DB }),
});
```

With REST credentials or a custom client these features stay off, because Cloudflare only guarantees the rollback of a batch for the binding.

**Upgrade notes**

- Requires `@mastra/core` 1.90.0 or later.
- Upgrade every Worker that shares the database together, and stop the old version before the new one takes traffic. Deploy to 100% of traffic at once instead of using a gradual deployment. The versions can still overlap briefly, because locations switch within a few seconds and running requests finish on the old version. To avoid that, pause new requests and let running ones finish first. An older Worker doesn't see pending signals or runs stored with version 2. If you can't stop the old version first, set `durable.storageVersion: 1` and remove it once every Worker is upgraded. That option only keeps runs readable by the older version. While old and new Workers run together, signals can be missed, and an old and a new Worker can both answer on the same thread.
- With the binding, evented agents now run on the evented engine, and their new runs use storage version 2.
- Keep the `concurrency` of `.foreach()` at 10 or lower. Parallel writes to one run retry on conflict, and a write that conflicts 50 times throws.
- If you use `disableInit: true`, run `init()` against the database before you deploy, which adds one column and two tables.
- `saveThread()` now throws when the thread ID belongs to another resource. Use `updateThreadResourceId()` to move a thread with its messages.

**Fixes**

- Saving only working memory no longer undoes a concurrent change to the resource's metadata.
- `listTasks()` now honors the `resourceId` filter.
- Working memory that holds JSON is returned as text instead of an object.
- `listWorkflowRuns()` counts only the runs of the workflow you ask for.
