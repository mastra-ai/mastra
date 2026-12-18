---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Page through unresolved importer refusals with `knowledge.importers.refusals(bindingId)` on in-memory, PostgreSQL and LibSQL stores. Implement `replay(ctx, records)` on a local importer to re-read selected records without advancing its saved cursor. Run receipts still sample the first 100 refusals.

If you manage PostgreSQL or LibSQL schemas manually, create `mastra_knowledge_importer_refusals` before running importers after the upgrade. Reapply the SQL from the updated adapter’s `getImportersExportDDL()` or run `await storage.initKnowledge()` once. Every flush reads this table, even when no items are refused.
