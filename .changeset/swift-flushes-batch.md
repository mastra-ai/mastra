---
'@mastra/core': minor
---

Importer flushes now read and write in batches on stores that support it (PostgreSQL, LibSQL, in-memory). The importer reads and locks the rows a flush needs in a few queries, works out every item against that copy, then saves all page, note and node changes in one batch instead of one query per change. The pages, nodes, notes and activity it leaves are the same as saving item by item.

A flush that moves or removes a page is still saved item by item, and the host logs why. Stores without the batch methods (MySQL, MongoDB, older adapters) are unchanged.
