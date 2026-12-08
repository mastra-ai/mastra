---
'@mastra/libsql': patch
'@mastra/mysql': patch
---

Fixed thread lists returning threads with the same `createdAt` or `updatedAt` in an unstable order. Threads that share a timestamp are now ordered by ID in the same direction, so paging never repeats or skips a thread.
