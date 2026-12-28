---
'@mastra/core': minor
'@mastra/libsql': minor
---

Added `workloadId` to Vault so background code, such as an importer or a scheduled job, can hold its own credentials. A workload can use only the grants made to it, never those of a user, an agent or the environment.

```ts
await vault.grants.create({
  orgId: 'acme',
  workloadId: 'importer:linear-docs',
  label: 'Linear',
  hosts: ['api.linear.app'],
  credential: { type: 'static', secret: process.env.LINEAR_API_KEY },
});
```
