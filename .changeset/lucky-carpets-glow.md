---
'@mastra/core': minor
---

Added Enterprise Vault server and sandbox bindings. Use `vault.bind()` to isolate grants and `getBinding()` to recover a binding from trusted storage before rotating its token with `renew()`. Sessions expire after five minutes by default; set `session.ttlMs` to customize the lease.
