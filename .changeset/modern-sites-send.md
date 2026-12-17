---
'@mastra/core': minor
---

Require expiring Vault sessions and integrity fields on stored grants and sessions. Storage adapters must implement `compareAndSetSession` instead of `saveSession` and atomically persist the replacement MAC on revocation. For sandbox bindings, replace `session: { lifetime: "binding" }` with a finite lease such as `session: { ttlMs: 300000 }`.
