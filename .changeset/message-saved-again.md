---
'@mastra/memory': patch
---

Fixed `saveMessages` failing on MySQL and SQL Server when a stored message was saved again with another `createdAt`. The message is updated and keeps its first date.
