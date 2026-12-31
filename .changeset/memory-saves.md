---
'@mastra/memory': patch
---

Fixed `saveThread` and `createThread` deleting another resource's thread with the same id. Fixed `saveMessages` failing on MySQL and SQL Server when a stored message was saved again with another `createdAt`.
