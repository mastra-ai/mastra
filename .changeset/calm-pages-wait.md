---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added the table that will let Knowledge importers save pages first and fill in their text later. Nothing uses it yet.

PostgreSQL and LibSQL create the empty table and its indexes during Knowledge setup on new and existing databases. Setup leaves an existing table alone. On an existing PostgreSQL database, setup warns if the app cannot create the table. An administrator can use `getPageFillsExportDDL()`. LibSQL apps without permission to create tables need `disableInit: true` and the exported SQL.
