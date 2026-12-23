---
"@mastra/core": minor
---

Added the host-only `Knowledge.restoreDeletedPage()` method. It checks the deletion version and requires the host to confirm write access and ownership before restoring the original page ID. Stores without restore support refuse the operation.

```ts
const restored = await knowledge.restoreDeletedPage({
  id: deleted.id,
  // The page's version after the deletion.
  expectedVersion: deleted.version,
  author: 'admin@example.com',
  // Runs inside the write transaction. `canRestore` is your own access and ownership check.
  check: async ({ page, parent }) => ((await canRestore(page, parent)) ? 'allow' : 'access_denied'),
});
```
