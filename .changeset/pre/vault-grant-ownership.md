---
'@mastra/core': minor
---

Added more ways to own and scope Enterprise Vault grants.

- **Environment grants:** create a grant with `environmentOwned: true` and every agent in that environment can use it. An agent's own grant still takes priority.
- **Scoped user grants:** bindings inside an org, project, or environment can link a user grant created at that wider scope as a parent grant. Direct sessions still only see grants at their exact scope.
- **One grant per host:** each owner can have only one live grant per host. Creating a second one fails, and if more than one grant could match a request, Vault refuses it with `ambiguous_credential` instead of guessing. To replace a grant, revoke the old one before creating the new one (previously you could create first). Access to those hosts is unavailable in between.
- **Expiry on checks:** successful `vault.check()` results now include when the source credential expires, so callers know when to refresh.

```ts
await vault.grants.create({
  orgId,
  projectId,
  environmentId,
  environmentOwned: true,
  label: 'Shared Acme key',
  credential: { type: 'source', source: 'acme' },
});
```
