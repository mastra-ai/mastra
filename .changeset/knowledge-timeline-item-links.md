---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

`[[Page]]` links in timeline item text now resolve like links in a page body. They count toward the linked page's backlinks and link counts, and draw as edges from the timeline page. `[[page@itemId]]` points at one item: it counts as a link to the timeline page, and the new `readKnowledgeItemLinks(await knowledge.getStorage(), { pageId, read })` lists which pages and items link each item. A link to a removed item stays on the page but is no longer listed under the item. Links to a page that does not exist yet resolve once it is created, and a rename updates them. Importers repair these links in bounded steps after each run, so large imports stay within their per-flush statement budget.

A stamped item's links count only for readers who can read one of its stamp scopes.
