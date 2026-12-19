---
'@mastra/core': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Retry interrupted Knowledge vector deletions with `knowledge.cleanupEmbeddings()` without calling an embedding model. PostgreSQL and LibSQL check the exact vector IDs before clearing cleanup records. The result reports unverified deletions separately when a vector adapter cannot check IDs. MySQL and MongoDB record note restores and report unverified retirement when the store cannot lock the source during cleanup.
