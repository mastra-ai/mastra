---
'@mastra/mssql': minor
---

Agent and workflow runs on SQL Server now keep their messages and step results when several servers share the database, as with `@mastra/pg`. Requires `@mastra/core` 1.90 or later.

**Signals reach a run on any server**

A signal sent to a running evented agent is stored in the database, so the run receives it on whichever server it runs. Threads can also be cloned now.

**Workflow runs can store only what changed**

Set `storageVersion: 2` to stop saving the whole snapshot at each step:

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

**`saveThread` keeps a thread's owner**

`saveThread` now throws when the thread belongs to another resource. Use `updateThreadResourceId` to move a thread and its messages:

```ts
// Before: changed the thread's owner, but not its messages'
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```

`init()` adds two tables and one nullable column. If you set `disableInit: true`, run `init()` once before you deploy this version.
