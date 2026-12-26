---
'@mastra/mssql': minor
---

Added durable agents and workflows across several servers that share one SQL Server database:

- A thread has one active run at a time, and another server can take it over after a crash.
- A signal sent to a running evented agent reaches it on any server.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default.
- An evented step that's delivered twice no longer saves its result twice, and a late result no longer brings a deleted run back.
- Working memory updates from several servers are merged.
- Threads can be cloned.

```ts
const workflow = createWorkflow({
  id: 'orders',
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

- Upgrade all servers that share the database together: stop the old servers before the new ones take traffic. An older version can't read the runs that evented agents now store, doesn't see stored signals, and can run a turn on the same thread as a new server. `durable.storageVersion: 1` only keeps new runs readable by old servers. It doesn't make it safe to run both versions together.
- Requires `@mastra/core` 1.90.0 or later. Signals and `storageVersion: 2` need a database compatibility level of 130 or higher.
- If you set `disableInit: true`, run `init()` before the new servers start. It adds one column and two tables.
- `saveMessages()` now throws when any thread in the batch is missing, not only the first message's thread.

**Fixed**

- Saving a message again keeps its `createdAt`, so it no longer moves in the conversation.
