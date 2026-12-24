---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

Knowledge now stores each property schema definition that pages are saved with, so earlier definitions are still available after you change the schema. A page refers to the definition it was first saved with. Later edits under the same revision are checked against the current definition.

Knowledge adds `mastra_knowledge_schema_definitions` automatically when it opens a new or existing database. It stores earlier definitions only if you save a page with them before you change the schema.

If your app can't create the table, Knowledge logs a warning and still saves pages without their definitions. Ask a database administrator to run the SQL from `KnowledgePG.getSchemaDefinitionsExportDDL(schemaName)`, `KnowledgeLibSQL.getSchemaDefinitionsExportDDL()` or `KnowledgeMySQL.getSchemaDefinitionsExportDDL()`. On MongoDB, the warning gives the command to create the collection with its unique index.

On PostgreSQL, `exportSchemas()` and `KnowledgePG.getExportDDL()` include the table. If a different role than your app's creates the table, grant the app's role `SELECT`, `INSERT` and `DELETE` on `mastra_knowledge_schema_definitions`. Without all three, pages still save, but Knowledge doesn't store their definitions.

Read a stored definition with the new experimental `getSchemaDefinition({ name, fingerprint })` storage method.
