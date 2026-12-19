---
'@mastra/core': minor
---

Vault can now encrypt grant secrets with your own key service, such as a cloud KMS, through the new `encryption` option. A secret that can't be decrypted (for example because the key service is down or access is denied) is now denied with a 502 instead of throwing.

```ts
const vault = new Vault({
  storage,
  encryption: {
    seal: (plaintext, aad) => kms.encrypt(plaintext, aad),
    open: (sealed, aad) => kms.decrypt(sealed, aad),
  },
});
```
