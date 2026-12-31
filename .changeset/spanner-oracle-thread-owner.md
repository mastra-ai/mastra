---
'@mastra/spanner': patch
'@mastra/oracledb': patch
---

Fixed `saveThread` changing the owner of a stored thread while its messages kept the old one. Saving a thread that belongs to another resource now throws, as with `@mastra/pg`, and saving a thread again keeps its stored `createdAt`. Upgrade `@mastra/memory` together with this package: an older one deletes the stored thread when its save is refused because another process stored it first.

To move a thread with its messages, use `updateThreadResourceId`:

```ts
await memory.updateThreadResourceId({ threadId: 'thread-1', resourceId: 'new-owner' });
```
