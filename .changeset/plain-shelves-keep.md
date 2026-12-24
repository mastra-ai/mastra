---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

Knowledge now stores each property schema definition that pages are saved with, so earlier definitions are still available after you change the schema. A page refers to the definition it was first saved with. Later edits under the same revision are checked against the current definition.

New databases have storage for definitions. Startup doesn't change an existing database. To add the storage to one, run this once:

```ts
const knowledgeStorage = await storage.getStore('knowledge');
await knowledgeStorage?.createSchemaDefinitionStorage?.();
```

On PostgreSQL, you can run the SQL from `KnowledgePG.getSchemaDefinitionsExportDDL(schemaName)` instead. `KnowledgePG.getExportDDL()` doesn't include this table.

Until you do, pages save as before and their definitions aren't stored. Read a stored definition with the new experimental `getSchemaDefinition({ name, fingerprint })` storage method.
