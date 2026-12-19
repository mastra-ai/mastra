---
"@mastra/pg": minor
---

Added `lockTimeoutMs` to `KnowledgePG.migrateKnowledgeLinkIndexes` to bound each lock wait without changing the five-second default.

Knowledge now upgrades legacy PostgreSQL link indexes in the background on initialization. Reopen existing handles after activation for depth 100. Set `autoMigrateKnowledgeLinkIndexes: false` to opt out before rolling upgrades. With `disableInit`, automatic migration requires explicit `true` or a call to `initKnowledge()` without the opt-out.

The background upgrade requires a direct connection that keeps the same PostgreSQL session. For PgBouncer in transaction mode or a pooled Neon URL, set `autoMigrateKnowledgeLinkIndexes: false` and run `KnowledgePG.migrateKnowledgeLinkIndexes({ pool: directPool, schemaName }, { activate: true })` over a direct connection once all clients support extended limits.
