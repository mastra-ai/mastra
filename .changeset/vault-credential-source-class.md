---
'@mastra/core': minor
---

**Breaking (Enterprise Vault, alpha):** credential sources are now created with `new CredentialSource({...})` instead of plain objects. A source now declares its own parameter and secret schemas, can compute hosts from a grant's parameters, and says which runtimes (server, sandbox) it supports. Vault validates grants against these schemas when they are created.

```ts
// Before
const source = { id: 'acme', hosts: ['api.acme.com'], authorize, resolve };

// After
const source = new CredentialSource({
  id: 'acme',
  params: z.object({ host: z.string() }),
  hosts: params => [params.host],
  authorize,
  resolve,
  runtimes: { server: {} },
});
```

Sandbox sources can also list setup commands (for example installing a CLI) that run when the sandbox template is built. Bare hostnames such as `localhost` are now accepted as source hosts.
