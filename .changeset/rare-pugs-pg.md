---
'@mastra/pg': patch
---

Knowledge importer nodes now store a hash of each imported page body in a new `body_hash` column, so `ctx.items.lookup` can report a person's edit to the body. Init and the exported importer DDL add the column to existing databases.
