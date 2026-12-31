---
'@mastra/cloudflare-d1': minor
---

Added durable agents and workflows across several Workers that share one D1 database. With the Workers binding:

- A thread has one active run at a time, and another Worker can take it over after a crash.
- A signal sent to a running evented agent reaches it on any Worker.
- Evented workflows can use D1 as their store.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default.
- Working memory and thread metadata updates from several Workers are merged.
- Threads can be cloned, and messages can be listed by resource.

```ts
const mastra = new Mastra({
  storage: new D1Store({ id: 'd1-storage', binding: env.DB }),
});
```

The REST API and custom clients don't support these features.

Dynamic workflows are now stored in D1, with every kind of connection, so they're still there after a restart.

**Changed `saveThread()`**

It now throws when the thread belongs to another resource. Move a thread and its messages with `updateThreadResourceId()`:

```ts
// Before
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

**Upgrading**

- Upgrade all Workers that share the database together, because an older version can't read the runs and signals that new Workers store. Pause new requests, let running ones finish, and deploy to 100% of traffic instead of using a gradual deployment.
- Requires `@mastra/core` 1.90.0 or later.
- If you set `disableInit: true`, run `init()` before you deploy.
- Keep the `concurrency` of `.foreach()` at 10 or lower.

**Fixed**

- Saving only working memory no longer undoes a concurrent change to the resource's metadata.
- `listTasks()` honors the `resourceId` filter.
- Working memory that holds JSON is returned as text instead of an object.
- `listWorkflowRuns()` counts only the runs of the workflow you ask for.
