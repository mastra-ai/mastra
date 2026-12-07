---
'@mastra/pg': patch
---

Report bulk sequence removal refusals in input order, including a NUL-containing writer before a later invalid item ID. Keep sibling removals uncommitted when the batch is refused.
