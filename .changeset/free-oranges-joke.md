---
'@mastra/core': minor
---

Added `Vault` and `HmacGrantSigner` to `@mastra/core/vault/ee`. Vault uses a storage domain directly to verify signed, expiring sessions and grants before forwarding requests.

```ts
import { Vault } from '@mastra/core/vault/ee';

const storage = await store.getStore('vault');
if (storage) {
  const vault = new Vault({ storage, encryptionKey: process.env.MASTRA_VAULT_KEY! });
}
```
