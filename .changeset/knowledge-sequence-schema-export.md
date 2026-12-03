---
'@mastra/pg': patch
---

Include sequence tables and indexes in PostgreSQL schema exports so stores provisioned with initialization disabled can write and read items. A database provisioned from an older export, without the sequence tables, keeps taking ordinary page writes.
