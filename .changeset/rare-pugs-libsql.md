---
'@mastra/libsql': patch
---

Knowledge importer nodes now store a hash of each imported page body in a new `bodyHash` column, so `ctx.items.lookup` can report a person's edit to the body. Init adds the column to existing databases. A store opened with `disableInit` on a database from before the column keeps importing; those items read back with no baseline until the column is added.
