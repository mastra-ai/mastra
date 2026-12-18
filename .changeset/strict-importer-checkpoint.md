---
'@mastra/core': patch
---

Pass `{ strict: true }` to `ctx.state.set(key, value, options)` in a Knowledge importer to stop the run before saving a checkpoint after an item refusal. Accepted writes remain committed and can replay. The default still saves state after individual refusals.

If you manage PostgreSQL or LibSQL schemas manually, create `mastra_knowledge_importer_refusals` before running importers after the upgrade. Reapply the SQL from the updated adapter’s `getImportersExportDDL()` or run `await storage.initKnowledge()` once. Every flush reads this table, even when no items are refused.
