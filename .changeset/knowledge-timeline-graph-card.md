---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Added an in-graph timeline card to the Knowledge graph. When you select a timeline page, it opens in place as a card that lists 5 items, with Newer and Older buttons to page through the rest. Each item's links leave from a dot just outside the card at the middle of its row, on the side nearest the page at the other end, and end on a dot of the same colour beside that page. Each row shows its incoming count in orange and its outgoing count in green. Hover a row, or tap it on a touch screen, to bring its lines and their pages forward; a second tap opens the item. A link to an item on another timeline ends on a small tag named for that item. The graph pans just enough to show the whole card.

Added `useKnowledgeItemLinks({ knowledgeKey, pageId, itemIds })` to `@mastra/react` to read the links of the items a timeline card shows.
