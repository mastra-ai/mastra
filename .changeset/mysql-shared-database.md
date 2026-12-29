---
'@mastra/mysql': minor
---

Added durable agents and workflows across several servers that share one MySQL database:

- A thread has one active run at a time, and another server can take it over after a crash.
- A signal sent to a running evented agent reaches it on any server.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default.
- Working memory updates from several servers are merged.

```ts
const report = createWorkflow({
  id: 'report',
  inputSchema,
  outputSchema,
  options: { storageVersion: 2 },
});
```

**Changed `saveThread()`**

It now throws when the thread belongs to another resource, and keeps the stored `createdAt`. Move a thread and its messages with `updateThreadResourceId()`:

```ts
// Before
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

**Upgrading**

- Requires `@mastra/core` 1.90.0 or later and MySQL 8.0.17 or later.
- Stop all servers that share the database before you start the new version. Old and new versions can't run together.
- If you set `disableInit: true`, run `init()` before the new servers start.

**Fixed**

- Saving older messages no longer moves a thread down in lists sorted by `updatedAt`.
- `updateSchedule()` now saves a new `target`.
