---
'@mastra/pg': patch
'@mastra/libsql': patch
'@mastra/turso': patch
---

Fixed the `createdAt` that `saveMessages` returns for a message that was already stored. The stored date is kept, and is now also the one returned.
