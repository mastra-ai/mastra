---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Importer flushes now read and write in batches on stores that support it (PostgreSQL, LibSQL, in-memory). The importer reads and locks the rows a flush needs in a few queries, works out every item against that copy, then saves all page, note and node changes in one batch instead of one query per change. Moves and removes are batched too. The pages, nodes, notes and activity it leaves are the same as saving item by item.

When a flush can't be batched, it is saved item by item. The flush receipt then has a `fallback` reason, the run's counts add `fallbacks`, and the host logs a warning. Stores without the batch methods (MySQL, MongoDB, older adapters) are unchanged.

Knowledge stores can now read the pages under several pages in one query with the optional `getPageSubtrees()` method.
