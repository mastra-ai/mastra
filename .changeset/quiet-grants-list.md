---
'@mastra/client-js': patch
'@mastra/server': patch
---

The agent-controller permissions endpoint now also returns the "Always allow" grants for the session's current thread, and a new `DELETE .../permissions/grants/categories/:category` endpoint revokes one. In client-js, `session.getPermissions()` includes `grants` and `session.revokeCategoryGrant(category)` resolves `{ revoked }`.

```ts
const { grants } = await session.getPermissions();
if (grants?.categories.includes('execute')) {
  await session.revokeCategoryGrant('execute');
}
```
