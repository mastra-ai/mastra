---
'@mastra/core': patch
---

Fixed Knowledge imports falling back to saving item by item when a save changes what more than 100 pages link to. A save now re-resolves up to 1,000 linking pages in batches of 100. Later saves re-resolve the rest, including linking pages left waiting when a page moves under a parent that arrived late, and a run that ends with some left chains another run for them. Before, the save started over item by item, and pages past the first 100 kept stale links until `knowledge.reindexLinks()` ran.
