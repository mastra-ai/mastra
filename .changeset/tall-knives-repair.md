---
'@mastra/core': minor
---

Added type-only Enterprise Vault contracts to `@mastra/core/vault/ee` for grants, execution bindings, credential sources, and audit records. No runtime implementation is included.

```ts
import type { VaultClient } from '@mastra/core/vault/ee';

export function fetchProfile(client: VaultClient, url: URL) {
  return client.fetch(url);
}
```
