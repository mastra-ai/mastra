---
'@mastra/playground-ui': patch
---

`EmptyState`'s `actionSlot` now lays out its buttons itself: a wrapping row with a 12px gap, centered, or start-aligned once a split layout splits. Pass the buttons directly instead of wrapping them in a flex div.
