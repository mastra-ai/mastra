---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

Knowledge now stores the property schema definition that each page was saved with, so the definition is still available after you change the schema.

New databases have storage for definitions. Startup doesn't change an existing database. To add the storage to one, run this once:

```ts
const knowledgeStorage = await storage.getStore('knowledge');
await knowledgeStorage?.createSchemaDefinitionStorage?.();
```

Until you do, pages save as before and their definitions aren't stored. Read a stored definition with the new experimental `getSchemaDefinition({ name, fingerprint })` storage method.
