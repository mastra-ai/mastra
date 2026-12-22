---
'@mastra/inngest': patch
---

Fixed parallel `.foreach()` over a nested workflow returning the first item's result for every item when one resume answered them all. Each item now returns its own result.
