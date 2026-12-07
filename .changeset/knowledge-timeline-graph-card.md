---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Added an in-graph timeline card to the Knowledge graph. When you select a timeline page, it opens in place as a card that lists 5 items, with Newer and Older buttons to page through the rest. Each item's links draw from its row to the page at the other end, and a link to an item on another timeline ends on a small tag named for that item. The graph pans just enough to show the whole card.

Added `useKnowledgeItemLinks({ knowledgeKey, pageId, itemIds })` to `@mastra/react` to read the links of the items a timeline card shows.
