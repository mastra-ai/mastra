---
'@mastra/core': patch
---

Knowledge config takes `propertySchemas`: named property schemas, checked at construction, that a sequence names with `itemSchema` so consumers can rely on an item's shape before any importer runs. `knowledge.schema(name)` resolves a name from config first, then from the store's new optional `getSchemas()`; an invalid store entry is skipped with a warning, and the store's answer is reused for 30 seconds. `knowledge.itemSchema(name)` returns `{ name, resolved, schemaMissing }` for reads.
