---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added the table that will let Knowledge importers save pages first and fill in their text later. Nothing uses it yet.

PostgreSQL and LibSQL create the empty table and its indexes during Knowledge setup on new and existing databases. Setup leaves an existing table alone. If the app lacks permission to create the table, an administrator can use `getPageFillsExportDDL()`.
