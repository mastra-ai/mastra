---
'@mastra/core': minor
---

Vault binding grants can now borrow a credential from a live user- or agent-owned grant with `credential: { type: 'parent', grantId }` instead of copying it. Revoking the parent cuts off every binding that borrows it on the next request.

Source grants can also store an encrypted `secret` (for example a service-account key). The source receives the decrypted value as `secret` in `resolve()`.

**Breaking (Enterprise Vault, alpha):** the `authorization` option is removed, and passing it now throws. Every request is now checked against stored, signed grants, so grant signatures, linked grants, and host rules always apply. Grants delegated to an agent are also kept separate from the user's own grants: a user acting alone uses only grants without a `delegateAgentId`, and an agent uses only grants delegated to it.

```ts
// Before
new Vault({ storage, encryptionKey, signer, sources, authorization: { authorize } });

// After: create grants instead of approving requests in a hook
const vault = new Vault({ storage, encryptionKey, signer, sources });
await vault.grants.create({ orgId, userId, label: 'Acme', hosts: ['api.acme.com'], credential: { type: 'source', source: 'acme' } });
```

Link a sandbox binding to an existing grant:

```ts
const binding = await vault.bind({ orgId, userId, proxyUrl, delivery: { type: 'remote' }, target: { type: 'sandbox', sandboxId } });
await binding.grants.add({ orgId, label: 'Acme', credential: { type: 'parent', grantId: grant.id } });
```

Static grants now require a non-empty `secret` when they are created.
