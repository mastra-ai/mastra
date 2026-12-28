---
"@mastra/mssql": patch
---

Fixed the thread updatedAt timestamp after deleting messages in SQL Server. Deletions now use the same client clock and millisecond precision as message saves. Previously, a server outside UTC could shift the timestamp by hours.
