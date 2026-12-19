---
"@mastra/pg": minor
---

Added `lockTimeoutMs` to `KnowledgePG.migrateKnowledgeLinkIndexes` to bound each lock wait without changing the five-second default.

Knowledge now upgrades legacy PostgreSQL link indexes in the background on initialization. Reopen existing handles after activation for depth 100. Set `autoMigrateKnowledgeLinkIndexes: false` to opt out before rolling upgrades. With `disableInit`, automatic migration requires explicit `true` or a call to `initKnowledge()` without the opt-out.

The upgrade uses one transaction by default so transaction poolers keep the lock and timeout for the entire build. Writes to the link tables pause during the build. Set `knowledgeLinkIndexBuild: 'concurrent'` only on direct or session-affine connections to allow writes during index creation.
