---
'@mastra/libsql': patch
---

Fixed experiments on a LibSQL file database stalling for seconds per item and failing with `SQLITE_BUSY: database is locked` when two experiments ran at once. Experiment status, progress, and delete writes now wait for the store's write lock like the other experiment writes.
