---
'@mastra/playground-ui': patch
---

`EmptyState`'s `actionSlot` now lays out its buttons itself: a wrapping row with an 8px gap, centered, or start-aligned once a split layout splits. Pass the buttons directly instead of wrapping them in a row div; a wrapper that stacks them vertically stays.
