---
'@mastra/mongodb': patch
---

Fixed `saveThread()` changing the owner of a thread. It now throws when the thread belongs to another resource, and keeps the stored `createdAt`. Move a thread and its messages with `updateThreadResourceId()`:

```ts
// Before
await memoryStore.saveThread({ thread: { ...thread, resourceId: 'user-2' } });

// After
await memoryStore.updateThreadResourceId({ threadId: thread.id, resourceId: 'user-2' });
```
