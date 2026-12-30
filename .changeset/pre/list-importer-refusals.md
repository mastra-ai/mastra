---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Page through unresolved importer refusals with `knowledge.importers.refusals(bindingId)` on in-memory, PostgreSQL and LibSQL stores. Implement `replay(ctx, records)` on a local importer to re-read selected records without advancing its saved cursor. Run receipts still sample the first 100 refusals.
