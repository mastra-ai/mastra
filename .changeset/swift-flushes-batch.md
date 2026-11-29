---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Importer flushes now read and write in batches on stores that support it (PostgreSQL, LibSQL, in-memory). The importer reads and locks the rows a flush needs in a few queries, works out every item against that copy, then saves all page, note and node changes in one batch instead of one query per change. Moves and removes are batched too, and so are the link-index repairs and the run's change records. On PostgreSQL a flush of 5, 20 or 40 new or edited pages now takes under 60 statements, against about 950 for 20 pages before. The pages, nodes, notes, links and activity it leaves are the same as saving item by item.

Settling is batched as well. After each save the importer moves pages whose parent has arrived and rewrites links that now resolve; it now does this for the whole slice in one batch instead of page by page. A slice makes at most 50 moves and leaves the rest for the next one. On PostgreSQL a slice takes about 50 statements plus one a move, against about 480 for 5 pages before.

When a flush or a settle slice can't be batched, it is saved item by item. The flush receipt then has a `fallback` reason, the run's counts add `fallbacks`, and the host logs a warning. Stores without the batch methods (MySQL, MongoDB, older adapters) are unchanged. For a flush to batch, a Knowledge store must implement `getPageChains()`, `getPagesByPaths()`, `getLastChildPositions()`, `listNotesByPages()`, `getPageSubtrees()`, `findPagesByNames()` and `applyPageWrites()`, and its importer store `getNodes()`, `getNodesByPages()` and `writeNodes()`. With any missing, the flush saves item by item.

Separately, importer stores can save a run's change records in one query with the optional `recordRunChanges()` method. The host uses it whenever it is there, batched flush or not:

```ts
await importers.recordRunChanges?.([
  { runId, sourceId: 'docs/intro', pageId: introId, change: 'created', title: 'Intro', path: 'docs/intro' },
  { runId, sourceId: 'docs/setup', pageId: setupId, change: 'updated', title: 'Setup', path: 'docs/setup' },
]);
```
