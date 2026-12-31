---
'@mastra/core': patch
---

Fixed the in-memory storage moving a message to another place in its conversation when it was saved again with another `createdAt`. It now keeps the stored date, as the database storages do.
