---
"@mastra/pg": minor
---

Added `lockTimeoutMs` to `KnowledgePG.migrateKnowledgeLinkIndexes` to bound each lock wait without changing the five-second default.
