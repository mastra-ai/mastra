---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added the table that will let Knowledge importers save pages first and fill in their text later. Nothing uses it yet.

Knowledge setup creates the table on new and existing databases. If you use `disableInit: true`, apply the SQL from `getImportersExportDDL()` before upgrading, even if you don't use importers. Knowledge setup needs a role that can create tables. If yours can't, run that SQL as the owner and set `disableInit: true`.
