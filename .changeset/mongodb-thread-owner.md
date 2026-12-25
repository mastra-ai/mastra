---
'@mastra/mongodb': patch
---

Fixed `saveThread()` changing the owner of an existing thread. Saving a thread that belongs to another resource now throws, as on PostgreSQL, and a second save keeps the original creation date. Use `updateThreadResourceId()` to move a thread and its messages:

```ts
// Before
await memory.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memory.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```
