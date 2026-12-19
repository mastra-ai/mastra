---
'@mastra/core': minor
---

Added Vault linked grants: a binding grant can borrow the credential of a live user- or agent-owned grant with `credential: { type: 'parent', grantId }` instead of copying it. The parent is re-checked on every request, so revoking it cuts off every binding that borrows it on the next request. Links can only narrow the parent's hosts, and a user's project- or org-scoped grant covers linked grants in a narrower binding.

```ts
const parent = await vault.grants.create({
  orgId,
  userId,
  label: 'gcp',
  credential: { type: 'source', source: 'gcp-service-account', secret: serviceAccountKey },
});

const binding = await vault.bind({
  orgId,
  userId,
  proxyUrl: 'https://vault.example.com',
  delivery: { type: 'remote' },
  target: { type: 'sandbox', sandboxId },
});
await binding.grants.add({ label: 'gcp', credential: { type: 'parent', grantId: parent.id } });
```

Added encrypted secrets on source grants: `credential: { type: 'source', source, params, secret }` stores `secret` sealed to the grant id and hands the decrypted value only to the source's `resolve()` as `input.secret`. Vault refuses a source secret when no encryption key is configured.

```ts
const vault = new Vault({ storage, encryptionKey: process.env.MASTRA_VAULT_ENCRYPTION_KEY! });
```

Added environment-owned grants (`environmentOwned: true` with `environmentId`), which every agent in that environment may use after its own grants, and a one-live-grant rule: creating a grant whose hosts overlap an existing grant for the same owner, scope and delegate fails with `A Vault grant for these hosts already exists`. Added the `ambiguous_credential` and `runtime_not_allowed` Vault rejections.
