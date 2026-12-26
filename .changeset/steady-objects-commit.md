---
'@mastra/cloudflare': minor
---

Added durable agents and workflows to `CloudflareDOStorage`. Pass `ctx.storage` to turn them on. `sql` is deprecated: it still works, without these features.

```ts
// Before
new CloudflareDOStorage({ sql: ctx.storage.sql });

// After
new CloudflareDOStorage({ storage: ctx.storage });
```

- A thread has one active run at a time, and signals sent to a running evented agent are stored with the thread.
- Evented workflows can use the object as their store, and a step that's delivered twice doesn't save its result twice.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default.
- Concurrent updates to working memory and thread metadata are merged.
- Threads can be cloned, and messages can be listed by resource.

**Changed `saveThread()`**

It now throws when the thread belongs to another resource. Move a thread and its messages with `updateThreadResourceId()`:

```ts
// Before
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

**Upgrading**

- You can use a gradual deployment, because each object runs one version at a time. After a rollback, the older version can't read the runs that evented agents now store and doesn't see stored signals. `durable.storageVersion: 1` only keeps new runs readable after a rollback.
- Requires `@mastra/core` 1.90.0 or later.
- If you set `disableInit: true`, run `init()` in each object before it serves requests.

**Fixed**

- Saving only working memory no longer undoes a concurrent change to the resource's metadata.
- `updateMessages()` saves a changed `threadId` or `resourceId`.
- `listMessages()` returns a `total` of 0 with `perPage: 0`, like the other stores, and throws when its query fails instead of returning an empty page.
- Working memory that holds JSON is returned as text instead of an object.
