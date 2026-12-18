---
'@mastra/core': minor
---

Vault binding grants can now borrow a credential from a live user- or agent-owned grant with `credential: { type: 'parent', grantId }` instead of copying it. Revoking the parent cuts off every binding that borrows it on the next request.

Source grants can also store an encrypted `secret` (for example a service-account key). The source receives the decrypted value as `secret` in `resolve()`.
