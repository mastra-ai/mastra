---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

Knowledge now stores each property schema definition that pages are saved with, so earlier definitions are still available after you change the schema. A page refers to the definition it was first saved with. Later edits under the same revision are checked against the current definition.

Knowledge adds `mastra_knowledge_schema_definitions` automatically when it opens a new or existing database. It stores earlier definitions only if you save a page with them before you change the schema.

If you use `disableInit: true`, run the SQL from `getSchemaDefinitionsExportDDL()` on your Knowledge store class before upgrading. On MongoDB, create the collection with `db.mastra_knowledge_schema_definitions.createIndex({ name: 1, fingerprint: 1 }, { unique: true })` instead.

Read a stored definition with the new experimental `getSchemaDefinition({ name, fingerprint })` storage method.
