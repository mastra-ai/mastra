---
'@mastra/core': patch
---

Fixed a type error when passing a Vault credential source with typed params to `sources`. Sources declared with a params schema now type-check:

```ts
const regional = new CredentialSource({
  id: 'regional',
  hosts: (params: { region: string }) => [`${params.region}.api.example.com`],
  params: z.object({ region: z.string() }),
  runtimes: { server: {} },
  authorize: async ({ params }) => params.region.length > 0,
  resolve: async ({ params }) => ({ headers: { 'x-region': params.region } }),
});

new Vault({ storage, encryption, sources: [regional] });
```
