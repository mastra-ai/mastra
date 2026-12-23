---
"@mastra/pg": minor
---

Added transactional Knowledge page restoration in PostgreSQL. Restoring a deleted page preserves its ID and sequence placement without overwriting a replacement page or recreating pins.

```ts
const knowledge = new Knowledge({ storage: new PostgresStore({ id: 'app', connectionString }), scopes });
const restored = await knowledge.restoreDeletedPage({
  id: deleted.id,
  // The page's version after the deletion.
  expectedVersion: deleted.version,
  author: 'admin@example.com',
  // Runs inside the write transaction. `canRestore` is your own access and ownership check.
  check: async ({ page, parent }) => ((await canRestore(page, parent)) ? 'allow' : 'access_denied'),
});
```
