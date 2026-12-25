---
'@mastra/cloudflare': minor
---

Added durable workflow and signal storage to `CloudflareDOStorage`. Pass `ctx.storage` instead of `ctx.storage.sql` to turn it on:

```ts
// Before
new CloudflareDOStorage({ sql: ctx.storage.sql });

// After
new CloudflareDOStorage({ storage: ctx.storage });
```

The store then writes related rows in one transaction, which adds:

- Evented workflows, where a repeated step delivery doesn't run a finished step again.
- Workflows with `storageVersion: 2`, which stores each step result in its own row.
- Signals sent to a running agent, stored with the thread.
- Merging of working memory and thread metadata written at the same time.
- Cloning threads and listing messages by resource.

`sql` still works and keeps these features off. It is now deprecated.

**Upgrade notes**

- Requires `@mastra/core` 1.90.0 or later.
- If you use `disableInit: true`, run `init()` in each object before it serves requests.
- `saveThread()` now throws when the thread ID belongs to another resource. Use `updateThreadResourceId()` to move a thread with its messages.

**Fixes**

- `updateMessages()` now saves a changed `threadId` or `resourceId`.
- Working memory that holds JSON is returned as text instead of an object.
