---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Knowledge now reads ancestors together when building page references and checking template pages on stores with batch support. PostgreSQL and LibSQL also resolve a nested key path in one query. The page depth limit stays at 10.
