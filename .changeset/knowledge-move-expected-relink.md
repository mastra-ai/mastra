---
'@mastra/core': minor
---

Added two Knowledge host APIs for apps that write pages by ID or race other writers.

**Move only the page you read.** `knowledge.movePage()` now takes `expected: { id, version }`, like `upsertPage()` and `removePage()`. If another page took the path, or the page changed or moved since you read it, the call throws `KnowledgeConflictError` and moves nothing. On PostgreSQL and libSQL, whose transactions keep outside writes out, this also catches a parent moved between the lookup and the move. Other stores, including the in-memory store, don't catch it, and on the in-memory store a refused move can roll back another write made at the same time. If the destination parent is removed in that gap, the call throws `KnowledgeNotFoundError`. Calls without `expected` behave as before.

```ts
await knowledge.movePage({
  scope: 'org:acme',
  path: 'inbox/plan',
  parent: 'done',
  expected: { id: page.id, version: page.version },
});
```

**Keep links current after a write by ID.** `knowledge.relinkPage({ id, change })` updates the link index for one page after a write that didn't go through `upsertPage()`, `removePage()` or `movePage()`, running the same link steps they run. Use it in place of `reindexLinks()`, which reads every page. `change` is `'body'`, `'created'`, `'renamed'`, `'removed'` or `'moved'` (which also covers the moved page's subtree). `'renamed'` takes the page's `formerName`, so a link by the old name can resolve to another page that still has it.

```ts
await store.updatePage({ id: page.id, expectedVersion: page.version, body, provenance });
await knowledge.relinkPage({ id: page.id, change: 'body' });
```
