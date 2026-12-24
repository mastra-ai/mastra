---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added the table that will let Knowledge importers save pages first and fill in their text later. Nothing uses it yet.

Knowledge setup creates the table on new and existing databases. Knowledge setup needs a role that can create tables. If yours can't, run the SQL from `getImportersExportDDL()` as the owner before upgrading and set `disableInit: true`, even if you don't use importers.
