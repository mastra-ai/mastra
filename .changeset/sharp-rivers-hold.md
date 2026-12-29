---
'@mastra/mssql': minor
---

Added durable agents and workflows across several servers that share one SQL Server database:

- A thread has one active run at a time, and another server can take it over after a crash.
- A signal sent to a running evented agent reaches it on any server.
- Workflows can set `storageVersion: 2`, which saves only what changed at each step. Evented agents use it by default from `@mastra/core` 1.92.0.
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

It now throws when the thread belongs to another resource. Move a thread and its messages with `updateThreadResourceId()`:

```ts
// Before
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

**Upgrading**

- Stop all servers on the old version before the new ones take traffic. The two versions can't share a database.
- Requires `@mastra/core` 1.90.0 or later. Signals and `storageVersion: 2` need a database compatibility level of 130 or higher.
- If you set `disableInit: true`, run `init()` before the new servers start.

**Fixed**

- Saving a message again keeps its `createdAt`, so it no longer moves in the conversation.
