---
'@mastra/cloudflare-d1': minor
---

Added durable agents and workflows across several Workers that share one D1 database. With the Workers binding:

- A thread has one active run at a time, and another Worker can take it over after a crash.
- A signal sent to a running evented agent reaches it on any Worker.
- Evented workflows can use D1 as their store, and a step that's delivered twice doesn't save its result twice.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default.
- Working memory and thread metadata updates from several Workers are merged.
- Threads can be cloned, and messages can be listed by resource.

```ts
const mastra = new Mastra({
  storage: new D1Store({ id: 'd1-storage', binding: env.DB }),
});
```

The REST API and custom clients don't get these features, because Cloudflare only guarantees that a batch is rolled back as a whole for the binding.

**Changed `saveThread()`**

It now throws when the thread belongs to another resource. Move a thread and its messages with `updateThreadResourceId()`:

```ts
// Before
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

**Upgrading**

- Upgrade all Workers that share the database together: stop the old version before the new one takes traffic. An older version can't read the runs that evented agents now store, doesn't see stored signals, and can run a turn on the same thread as a new Worker. `durable.storageVersion: 1` only keeps new runs readable by the old version. It doesn't make it safe to run both versions together.
- Don't use a gradual deployment. Requests that are already running finish on the old version, so pause new requests and let them finish before you deploy.
- Requires `@mastra/core` 1.90.0 or later.
- If you set `disableInit: true`, run `init()` before you deploy. It adds one column and two tables.
- Keep the `concurrency` of `.foreach()` at 10 or lower. Parallel writes to one run are retried when they conflict, and a write that conflicts 50 times throws.

**Fixed**

- Saving only working memory no longer undoes a concurrent change to the resource's metadata.
- `listTasks()` honors the `resourceId` filter.
- Working memory that holds JSON is returned as text instead of an object.
- `listWorkflowRuns()` counts only the runs of the workflow you ask for.
