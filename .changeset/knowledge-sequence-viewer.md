---
'@mastra/server': patch
'@mastra/client-js': patch
'@mastra/playground-ui': patch
---

Studio now shows a Knowledge sequence page's items under the page, in the sequence's own order: newest first on a timeline, first position first on a position sequence, with "Load more items" and a toggle to reverse it. If a later page fails, the items already loaded stay and a Retry button fetches it again. Each item shows its time, type, title, body, links and properties, with the properties its schema declares first. Item text renders as markdown, also for hosts that give no page navigation, keeping its line breaks and leaving fenced code exactly as written, and a `[[link]]` in it opens the page it names, the same way page bodies do, including pages the explorer has already loaded. A title is left out only when it repeats the whole text, or its start cut with an ellipsis; a title that names a different person or page than the text is kept, even when the two pages share a last name segment. A page listed twice no longer makes its name ambiguous to `[[links]]`. Indented code, fence-like lines and Setext headings in item text render as written. A child page listed as an item opens when you click its title. You can narrow the list to a From/To date range (timeline sequences only), one declared type or untyped items, or search it by keyword. Edited items are marked and deleted ones show as "Deleted". Reverse order is disabled during keyword search. Stored properties with names such as `toString` remain visible. An expanded sequence loads new child pages when its child count changes. `KnowledgeSequenceItems` is now a compound component (`Root`, `Schema`, `Filters`, `List`, `Pagination`) that fetches nothing; `KnowledgePageExplorer` takes a `renderSequence` host prop instead of `useSequence`, so the host owns the sequence queries. In the graph view, a focused sequence's card shows its first 3 items with a Hide/Show items toggle, so it fits a short window, also when the sequence is in no loaded part of the graph or tree, and nodes stay clear of the graph's controls.

The server adds `GET /knowledge/:knowledgeKey/pages/:pageId/sequence` (`since`, `until`, `order`, `type`, `untyped`, `cursor`, `limit`, or `q` for keyword matches). It refuses a date range or a timeline cursor on a position sequence with a 400. A page read of a sequence page now returns `sequence` with its `orderBy` and `itemSchema`: the named property schema resolved from Knowledge config (`{ name, resolved, schemaMissing }`), or null when it names none. Studio names the schema above the items with its description, and says so when config no longer has it. The client adds `knowledge.sequence(pageId, params)`.

```ts
const { items, nextCursor } = await client.getKnowledge('main').sequence(pageId, {
  types: ['deploy'],
});
```
