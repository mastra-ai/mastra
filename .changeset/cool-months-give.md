---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mongodb': patch
---

Fixed notification inbox reads replaying full notification backlogs. Reads without an ID now return a bounded page and mark only that page seen. Summary delivery leaves records unread. List, search, and read pages support an order-bound timestamp-and-ID cursor across in-memory, LibSQL, PostgreSQL, and MongoDB storage. Read with an ID can expand a record after its page has been viewed.

Inbox tool pages default to oldest-first by creation time. Direct storage reads retain newest-first ordering by default. Set `order: 'newest'` to sort by last update instead. Cursors reject a different order. Recent Factory report and rate-limit scans explicitly keep newest-first ordering.
