---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mongodb': patch
---

Fixed notification inbox reads replaying full notification backlogs. Reads without an ID now return a bounded newest-first page and mark only that page seen. Summary delivery leaves records unread. List, search, and read pages support a timestamp-and-ID cursor across in-memory, LibSQL, PostgreSQL, and MongoDB storage. Read with an ID can expand a record after its page has been viewed.
