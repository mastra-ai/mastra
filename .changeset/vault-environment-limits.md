---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added `approvedAgentIds` and `expiresAt` to environment-owned Vault grants, so a shared credential reaches only the agents you name and can stop working on a set date.

**Environment-owned grants now need approved agents.** Without `approvedAgentIds`, no agent can use the grant. Existing environment-owned grants stop working until you revoke and recreate them. Upgrade your storage package together with `@mastra/core`.

```ts
// Before: every agent in the environment could use it
await vault.grants.create({ ...scope, environmentOwned: true, label: 'Linear', hosts, credential });

// After
await vault.grants.create({
  ...scope,
  environmentOwned: true,
  approvedAgentIds: ['support-bot', 'triage-bot'],
  expiresAt: new Date('2027-06-30'), // optional
  label: 'Linear',
  hosts,
  credential,
});
```
