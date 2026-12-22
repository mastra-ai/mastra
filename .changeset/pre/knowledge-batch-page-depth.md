---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Knowledge now reads ancestors together when building page references and checking template pages on stores with batch support. PostgreSQL and LibSQL also resolve a nested key path in one query. In-memory storage, LibSQL and new PostgreSQL schemas support 100 levels and link references up to 8,192 UTF-16 units. Existing PostgreSQL schemas keep the previous limits until you run `KnowledgePG.migrateKnowledgeLinkIndexes` and activate the new indexes. Other stores still allow 10 levels and 512 units.
