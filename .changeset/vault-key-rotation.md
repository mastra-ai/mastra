---
'@mastra/core': minor
---

**Breaking (Enterprise Vault, alpha):** Vault encryption keys can now be rotated. Pass `encryptionKey` as a list of keys; the first key encrypts new secrets and the others are still used to read existing ones. Secrets are now stored in a new format that records the key used, so secrets encrypted by earlier alpha versions can no longer be read and must be re-created.

```ts
// Before
new Vault({ storage, encryptionKey: process.env.VAULT_KEY });

// After (a single string still works)
new Vault({
  storage,
  encryptionKey: [
    { id: '2026-12', secret: process.env.VAULT_KEY_NEW },
    { id: '2026-06', secret: process.env.VAULT_KEY_OLD },
  ],
});
```
