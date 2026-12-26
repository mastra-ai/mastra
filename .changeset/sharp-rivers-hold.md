---
'@mastra/mssql': minor
---

Agent and workflow runs on SQL Server now keep their messages and step results when several servers share the database, as with `@mastra/pg`. Requires `@mastra/core` 1.90 or later.

**Signals reach a run on any server**

A signal sent to a running evented agent is stored in the database, so the run receives it on whichever server it runs. Threads can also be cloned now.

**Workflow runs can store only what changed**

Evented agents now do this by default. On a workflow, set `storageVersion: 2` to stop saving the whole snapshot at each step:

```ts
const workflow = createWorkflow({
  id: 'orders',
  inputSchema,
  outputSchema,
  options: { storageVersion: 2 },
});
```

**Safer writes across servers**

- A workflow step delivered twice no longer runs again after it finished.
- Working memory updates from several servers no longer overwrite each other.
- A late step result no longer brings a deleted workflow run back.
- Saving a message again keeps its `createdAt`, so it no longer moves in the conversation.

**`saveThread` keeps a thread's owner**

`saveThread` now throws when the thread belongs to another resource. Use `updateThreadResourceId` to move a thread and its messages:

```ts
// Before: moved the thread and left its messages with the old owner
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

**Upgrading**

- Upgrade all servers that share the database together, and stop the old servers before the new ones take traffic. Evented agents now store new runs with version 2, which an older version can't read. If you can't stop the old servers first, set `durable.storageVersion: 1` on `Mastra`, and remove it once every server is upgraded. That option covers runs only: until then, an older server doesn't see pending signals, and an old and a new server can both run a turn on the same thread.
- `init()` adds two tables and one nullable column. If you set `disableInit: true`, run `init()` once before you deploy this version.
- Pending signals and `storageVersion: 2` need a database compatibility level of 130 or higher.
- `saveMessages` now fails when any thread in the batch is missing. Before, it checked only the first message's thread.
