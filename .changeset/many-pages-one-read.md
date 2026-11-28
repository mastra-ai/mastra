---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added batch reads to Knowledge storage, so code that reads many pages at once can do it in one query instead of one per page. Each returns exactly what the matching single-page read returns, row for row. They are optional: stores that don't implement them keep working, and callers fall back to the single reads.

- `getPageChains({ ids, read })`: each page and its parents, like `getPageParents`, for many pages.
- `getPagesByPaths({ scopeId, paths, read })`: the page at each path, like `getPageByPath`, in input order.
- `getLastChildPositions({ parentIds })`: the position a new child of each parent goes after.
- `listNotesByPages({ pageIds, read })`: every note on each page, like `listNotes`.
- `importers.getNodesByPages(pageIds)`: the imported node of each page, like `getNodeByPage`.

```ts
const chains = await knowledge.getPageChains({ ids: [docsId, guideId], read: 'all' });
const [intro, setup] = await knowledge.getPagesByPaths({
  scopeId,
  paths: [
    ['docs', 'intro'],
    ['docs', 'setup'],
  ],
  read: 'all',
});
```

`@mastra/pg` and `@mastra/libsql` implement all five, each in one query (LibSQL's notes read adds one query each for stamps and mentions).
