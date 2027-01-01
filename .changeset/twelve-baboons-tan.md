---
"@mastra/libsql": patch
---

Fixed stored scorers failing to load with `no such column: organizationId` on a LibSQL database that was created before `@mastra/libsql` 1.15.0. The missing columns are now added when the store starts.
