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

Until you do, pages save as before and their definitions aren't stored.

On PostgreSQL, `exportSchemas()` and `KnowledgePG.getExportDDL()` don't include this table. If you create your database from either one, or your app can't change tables, also run the SQL from `KnowledgePG.getSchemaDefinitionsExportDDL(schemaName)`.

If a different role than your app's creates the table, grant the app's role `SELECT`, `INSERT` and `DELETE` on `mastra_knowledge_schema_definitions`. Without all three, pages still save, but Knowledge doesn't store their definitions.

Read a stored definition with the new experimental `getSchemaDefinition({ name, fingerprint })` storage method.
