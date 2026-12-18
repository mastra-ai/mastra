---
'@mastra/core': minor
---

Vault binding grants can now borrow a credential from a user- or agent-owned grant instead of copying it, and credential sources can store an encrypted secret.

```ts
const grant = await vault.grants.create({
  orgId, projectId, environmentId, userId: 'alice', label: 'GCP logging',
  credential: { type: 'source', source: 'gcp', secret: serviceAccountJson },
});

const binding = await vault.bind({ orgId, projectId, environmentId, userId: 'alice', target, proxyUrl });
await binding.grants.add({ label: 'GCP logging', credential: { type: 'parent', grantId: grant.id } });
```

The source receives the decrypted secret as `secret` in `resolve()`. Revoking the parent grant cuts off every binding that borrows it on the next request.
