---
'@mastra/pg': minor
'@mastra/libsql': minor
---

Added the table that will let Knowledge importers save pages first and fill in their text later. Nothing uses it yet.

New databases get the table when Knowledge creates its importer tables. Opening a store never changes an existing database, so upgrade each one once:

```ts
import { KnowledgePG } from '@mastra/pg';
import { KnowledgeLibSQL } from '@mastra/libsql';

await KnowledgePG.migrateKnowledgePageFills({ connectionString, schemaName });
await KnowledgeLibSQL.migrateKnowledgePageFills({ url, authToken });
```

The upgrade adds one empty table and is safe to run again. If your app can't change tables, run the SQL from `getPageFillsExportDDL()` instead. Without the upgrade, existing importers and everything else in Knowledge keep working as before.
