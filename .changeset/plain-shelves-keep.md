---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

Knowledge now stores each property schema definition that pages are saved with, so earlier definitions are still available after you change the schema. A page refers to the definition it was first saved with. Later edits under the same revision are checked against the current definition.

Knowledge adds `mastra_knowledge_schema_definitions` automatically when it opens a new or existing database. It stores earlier definitions only if you save a page with them before you change the schema.

On PostgreSQL, MySQL and MongoDB, Knowledge warns once if it can't create or write to `mastra_knowledge_schema_definitions`. Pages still save without definitions. If your app lacks access, ask a database administrator to check these permissions:

- PostgreSQL: `SELECT`, `INSERT` and `DELETE`. Both `exportSchemas()` and `KnowledgePG.getExportDDL()` include the table. To create only this table, run the SQL from `KnowledgePG.getSchemaDefinitionsExportDDL(schemaName)`.
- MySQL: `SELECT`, `INSERT`, `UPDATE` and `DELETE`. To create the table, run the SQL from `KnowledgeMySQL.getSchemaDefinitionsExportDDL()`.
- MongoDB: `find`, `insert`, `update` and `remove` on the collection. To create it, run `db.mastra_knowledge_schema_definitions.createIndex({ name: 1, fingerprint: 1 }, { unique: true })`. Startup still needs index permissions on the other Knowledge collections.

LibSQL startup requires permission to create tables, even on an existing database. If your app lacks that permission, set `disableInit: true` and have an administrator provision the database. For an existing database, run the SQL from `KnowledgeLibSQL.getSchemaDefinitionsExportDDL()`.

Read a stored definition with the new experimental `getSchemaDefinition({ name, fingerprint })` storage method.
