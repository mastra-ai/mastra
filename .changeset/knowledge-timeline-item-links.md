---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

`[[Page]]` links in timeline item text now resolve like links in a page body. They count toward the linked page's backlinks and link counts, and draw as edges from the timeline page. Links to a page that does not exist yet resolve once it is created, and a rename updates them. Importers repair these links in bounded steps after each run, so large imports stay within their per-flush statement budget.

`[[page@itemId]]` points at that one item, never at its page. A page whose name is the whole `page@itemId` text wins when the link is resolved. If a page-body link already points at an item before that whole-name page is created, it keeps its old target until `knowledge.reindexLinks()` runs. A link to an item counts only while the item is live and readable: a link to a removed item drops out, with no fallback to the timeline page.

`readKnowledgeItemLinks(await knowledge.getStorage(), { pageId, itemIds, read })` reads the links in and out of up to 20 items of a timeline at once. The window holds up to 100 links per direction, split between the items with at least one each, so many items with a small limit can return more than the limit; each item and direction has a `more` flag and a cursor for the rest.

`knowledge_read` shows agents the links in and out of an item when they read `<page>@<itemId>`, and the timeline items linking a page when they read the page, 20 at a time with a `linksCursor` for more.

When a page moves, the timeline items linking it are re-resolved one chunk of 100 at a time, as on a rename; the page keeps its id, so links left for later still point at it. When a timeline moves to another scope, up to 100 of its items that hold links are re-resolved there; past that the move warns, and `knowledge.reindexLinks()` repairs the rest.

A stamped item's links count only for readers who can read one of its stamp scopes.

For example, read one item's links with the caller's held scopes:

```ts
import { readKnowledgeItemLinks } from '@mastra/core/knowledge';

const links = await readKnowledgeItemLinks(await knowledge.getStorage(), {
  pageId: timelinePageId,
  itemIds: [itemId],
  read: await knowledge.readScopeFor(principals),
});
```

Agent sequence writes return a `warning` alongside the saved item if link repair fails. The item stays saved; `knowledge.reindexLinks()` repairs its links.
