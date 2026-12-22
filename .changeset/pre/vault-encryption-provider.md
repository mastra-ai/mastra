---
'@mastra/core': minor
---

**Breaking (Enterprise Vault, alpha):** `Vault` now requires an `encryption` option, and `encryptionKey` is removed. Pass `LocalEncryption` for a local key ring, or your own `VaultEncryption` subclass to use a key service such as a cloud KMS. A secret that can't be decrypted (for example because the key service is down or access is denied) is now denied with a 502 instead of throwing.

```ts
// Before
new Vault({ storage, signer, encryptionKey: process.env.VAULT_KEY });

// After
import { LocalEncryption, Vault } from '@mastra/core/vault/ee';

new Vault({
  storage,
  signer,
  encryption: new LocalEncryption({ keys: [{ id: 'default', secret: process.env.VAULT_KEY! }] }),
});
```

Keep the id `'default'` for a key you previously passed as a single `encryptionKey` string, or existing secrets will not decrypt.

To use a key service, extend `VaultEncryption` and implement `seal()` and `open()`. An optional `verify()` runs once before first use so misconfiguration fails early.
