---
'@mastra/core': minor
---

Vault credential sources now declare the hosts they serve and confirm grant ownership. A source grant can omit `hosts` to use the source's list, or pass a subset to narrow it. Hosts outside the source's list are refused when the grant is created and on every request. Each source's `authorize()` runs once at grant creation and must return `true` before the grant is stored. Source credentials are reused for at most 60 seconds.

```ts
const vault = new Vault({
  storage,
  signer,
  sources: [
    {
      id: 'github',
      hosts: ['api.github.com'],
      authorize: async ({ owner, params }) => connections.isOwnedBy(params.connectionId, owner),
      resolve: async ({ grant }) => ({ headers: { authorization: `Bearer ${await tokenFor(grant)}` } }),
    },
  ],
});

await vault.grants.create({
  orgId,
  userId,
  label: 'GitHub',
  credential: { type: 'source', source: 'github', params: { connectionId } },
});
```
