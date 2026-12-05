---
'@mastra/core': minor
---

Agents and apps can now delete a Knowledge page together with every page under it in one call.

**Agents opt in.** Set `tools: { write: { allowBulkEdits: true } }` on `Knowledge`. `knowledge_page` op `delete` then takes `withChildren: true` and `expectedPages`, the number of pages it expects to delete (the page itself included, at most 2,000). When the count is wrong, nothing is deleted and the error gives the current count. Without the flag, a page with child pages is still refused, as before.

```ts
const knowledge = new Knowledge({ storage, tools: { read: true, write: { allowBulkEdits: true } } });
// agent: knowledge_page { op: 'delete', page: '<id>', withChildren: true, expectedPages: 12 }
```

**Apps delete by id.** `knowledge.removePage()` now also takes `{ id, expectedVersion? }`, for pages without a key path, and takes the same `withChildren` and `expectedPages` options.

On stores with transactions (PostgreSQL, LibSQL, in-memory) the whole subtree is deleted or nothing is. On other stores, pages are deleted one at a time, and an error says how many were deleted before it stopped. Each deleted page records its own `page-deleted` change.

**Larger trees.** One move or merge now carries up to 10,000 pages (was 500). A delete with children takes up to 2,000 pages, so its transaction stays short. After a tree delete or a move, up to 5,000 pages that link into the tree are re-resolved, 100 at a time (was 100 in all); one-page writes keep the 100 limit.
