---
'@mastra/factory': patch
---

Fixed deleting a Factory work item getting slower as automation history grows. Finding and removing the item's past decisions now uses an index, which is added automatically the next time Factory starts.
