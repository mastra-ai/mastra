---
'@mastra/libsql': minor
---

Added `VaultLibSQL` for persistent Vault sessions, grants and bindings. Use `await store.getStore('vault')` with `LibSQLStore`. Requires `@mastra/core` 1.90.0-alpha.15 or later in the 1.x line.
