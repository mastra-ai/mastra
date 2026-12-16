---
'@mastra/core': minor
'@mastra/platform': patch
'@mastra/mongodb': patch
'@mastra/libsql': patch
'@mastra/mysql': patch
'@mastra/pg': patch
---

Knowledge semantic search now checks page, note and sequence item revisions before ranking results. Existing vector indexes require a one-time full knowledge.reembed() using a contract 5 Knowledge store. Until that finishes, searches warn and use keywords only. Old indexes are not deleted automatically.
