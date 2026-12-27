---
"@mastra/core": patch
"@mastra/pg": patch
---

Knowledge skips inserts for saved page schema definitions. With both packages updated, PostgreSQL imports lock missing definitions before changing pages and keep the definitions, pages, and receipt in one transaction. If an edit reveals a missing definition late, the importer retries once within the original deadline.
