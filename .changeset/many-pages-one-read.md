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
- `findPagesByNames({ names, read, scopeId?, limit? })`: the pages with each name, like `findPagesByName`.
- `getPageSubtrees({ rootIds, limit })`: the live pages under each page, or `null` for a page with more than `limit` under it.

Check for a method before calling it, and fall back to the single read:

```ts
const ids = [docsId, guideId];
const chains = storage.getPageChains
  ? await storage.getPageChains({ ids, read: 'all' })
  : Object.fromEntries(
      await Promise.all(ids.map(async id => [id, await storage.getPageParents({ parentId: id, read: 'all' })])),
    );
```

`@mastra/pg` and `@mastra/libsql` implement all seven, each in one query, with two exceptions: LibSQL's notes read adds one query each for stamps and mentions, and `getPageSubtrees` reads a root again on its own when the combined read reaches its row cap.
