---
'@mastra/core': minor
---

Added `Vault` and `HmacGrantSigner` to `@mastra/core/vault/ee`. Vault uses a storage domain directly to verify signed grants and expiring sessions before forwarding requests.

```ts
import { Vault } from '@mastra/core/vault/ee';

// Set MASTRA_VAULT_KEY separately for signing.
const storage = await store.getStore('vault');
if (storage) {
  const vault = new Vault({ storage, encryptionKey: process.env.MASTRA_VAULT_ENCRYPTION_KEY! });
}
```
