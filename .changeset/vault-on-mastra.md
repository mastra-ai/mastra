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

`vault.caller()` works out who a tool call acts as. By default that's the user set by your auth provider (the `MastraUser` the server stores after authenticating; a `user` key sent in the request body is ignored) and the running agent, in `orgId` (default `'default'`). Pass `scope` to choose the org, project, environment and principal yourself, or return `null` to deny access. With no user and no agent, the call gets no Vault access.

**Breaking (EE alpha):** the unused `toolScope` option on `VaultOptions` is removed. It never had an effect, so delete it. Use `scope` if you need to choose the caller yourself.

```ts
// Before
new Vault({ storage, encryption, toolScope });

// After
new Vault({ storage, encryption });
// or, to pick the org/principal per call:
new Vault({
  storage,
  encryption,
  scope: ({ agentId }) => (agentId ? { orgId, principal: { agentId } } : null),
});
```
