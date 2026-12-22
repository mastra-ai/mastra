---
'@mastra/core': minor
---

Added a `vault` option to `Mastra`. Pass a `Vault` directly and read it back with `mastra.getVault()`:

```ts
import { Mastra } from '@mastra/core';
import { LocalEncryption, Vault } from '@mastra/core/vault/ee';

const mastra = new Mastra({
  vault: new Vault({ storage, encryption: new LocalEncryption({ keys }) }),
});
```

`vault.caller()` works out who a tool call acts as. By default that's the authenticated user (`requestContext.get('user').id`) and the running agent, in `orgId` (default `'default'`). Pass `scope` to choose the org, project, environment and principal yourself, or return `null` to deny access. With no user and no agent, the call gets no Vault access.

The unused `toolScope` option is removed.
