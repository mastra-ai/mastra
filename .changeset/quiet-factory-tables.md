---
'@mastra/pg': minor
---

Added `disableInit` to `PgFactoryStorage`. With it set, `ensureCollections` registers collection schemas without creating or altering tables, so a process can open a database whose tables are already current without running hundreds of DDL statements or taking table locks.

```ts
const storage = new PgFactoryStorage({ connectionString, disableInit: true });
```

Use it when tables are migrated elsewhere, for example at deploy time or behind a schema version you check yourself.
