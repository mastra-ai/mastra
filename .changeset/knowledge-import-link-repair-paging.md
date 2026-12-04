---
'@mastra/core': patch
---

Fixed Knowledge imports falling back to saving item by item when a save changes what more than 100 pages link to. A save now re-resolves up to 1,000 linking pages in batches of 100. Later saves re-resolve the rest, including linking pages left waiting when a page moves under a parent that arrived late, and a run that ends with some left chains another run for them when it re-resolved any linking pages, even if as many are left waiting. A run that re-resolved none doesn't chain for them. An importer host with `settleBudgetMs` at 0 or less never chains for them, even when its saves re-resolved up to 1,000. A settle slice starts no new batch of 100 once its time is up. An empty save re-resolves them even when the binding's folder is gone, and a waiting page deleted before its turn has its links cleared. Before, the save started over item by item, and pages past the first 100 kept stale links until `knowledge.reindexLinks()` ran.
