---
'@mastra/core': minor
---

Agents and apps can now delete a Knowledge page together with every page under it in one call.

**Agents opt in.** Set `tools: { write: { allowBulkEdits: true } }` on `Knowledge`. `knowledge_page` op `delete` then takes `withChildren: true` and `expectedPages`, the number of pages it expects to delete (the page itself included, at most 10,000). When the count is wrong, nothing is deleted and the error gives the current count. Without the flag, a page with child pages is still refused, as before.

```ts
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';

const knowledge = new Knowledge({
  storage,
  scopes: knowledgeMemoryScopes(),
  tools: { read: true, write: { allowBulkEdits: true } },
});
// agent: knowledge_page { op: 'delete', page: '<id>', withChildren: true, expectedPages: 12 }
```

**Apps delete by id.** `knowledge.removePage()` now also takes `{ id, expectedVersion? }`, for pages without a key path, and takes the same `withChildren` and `expectedPages` options.

Pages are deleted deepest first, 1,000 per transaction on stores with transactions (PostgreSQL, LibSQL, in-memory) and one at a time on others. If a chunk fails, the delete stops: on stores with transactions nothing in that chunk is deleted, on others the pages it deleted before the failure stay deleted. The error says how many pages were deleted and gives the `expectedPages` that finishes the delete in a second call. Every page left still has its parent. If a page still to delete was moved or edited since the tree was read, the delete stops before the next chunk, so pages moved out of the tree are never deleted. Each deleted page records its own `page-deleted` change.

**Larger trees.** One move or merge now carries up to 10,000 pages (was 500). A delete with children takes up to 10,000 pages; each 1,000-page transaction held its locks for about 1 s on PostgreSQL and 0.2 s on LibSQL in our tests (one 10,000-page transaction held them for 14.9 s and 4.4 s). After a tree delete or a move, up to 5,000 pages that link into the tree are re-resolved, 100 at a time (was 100 in all); one-page writes keep the 100 limit.
