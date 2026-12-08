---
'@mastra/libsql': patch
---

Fixed thread metadata updates dropping keys when two writers update the same thread at once, whether from two stores in one process or from separate processes. Concurrent `updateThread` and `updateThreadMetadata` calls now keep every key. Storage domains built from a local `url` now wrap their client the way `LibSQLStore` does, so two of them on one database file no longer stall each other until a timeout.
