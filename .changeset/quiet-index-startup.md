---
'@mastra/libsql': patch
---

Fixed `LibSQLStore.init()` failing with `SQLITE_BUSY` when another connection was writing to an up-to-date database. Startup now skips index write batches when no indexes need to change.
