---
'@mastra/mysql': minor
---

Added durable agents and workflows across several servers on one MySQL database.

- **Messages to a running agent**: a message sent to a running evented agent is stored in the database, so it reaches the run on whichever server executes it.
- **One run per thread**: servers agree through the database on which run holds a thread, also when a server stops in the middle of a run.
- **Workflow storage v2**: workflows can set `storageVersion: 2`, which stores each step result in its own row. Evented agents use it by default.
- **Redelivered steps**: an old or repeated workflow event no longer replaces a newer step result, brings back a deleted run, or deletes a run that has moved on.
- **Working memory**: servers that update different fields at the same time keep all of them.

```ts
const report = createWorkflow({
  id: 'report',
  inputSchema,
  outputSchema,
  options: { storageVersion: 2 },
});
```

**Upgrading**

- Upgrade all servers that share the database together: stop the old ones before the new ones take traffic. Evented agents now store new runs with version 2, which an older version can't read. An older server also doesn't see pending signals, and an old and a new server can both run a turn on the same thread. Setting `durable.storageVersion: 1` doesn't make a rolling upgrade safe, because it covers runs only.
- Requires `@mastra/core` 1.90.0 or later and MySQL 8.0.17 or later.
- `init()` adds a `signalRunId` column to `mastra_threads` and creates two tables for storage v2. Run it once if you set `disableInit`.
- `saveThread()` now throws when the thread belongs to another resource, instead of moving it, and keeps the stored `createdAt`. Use `updateThreadResourceId()` to move a thread:

```ts
await memoryStore.updateThreadResourceId({ threadId: 'thread-1', resourceId: 'user-2' });
```

Fixed saving older messages moving a thread down in lists sorted by `updatedAt`. The thread's `updatedAt` is now the time of the save.

Fixed `updateSchedule()` ignoring a new `target`, so an edited schedule no longer keeps running with its old input.
