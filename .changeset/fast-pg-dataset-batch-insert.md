---
'@mastra/pg': patch
---

Made adding many dataset items at once much faster on PostgreSQL. `batchInsertItems` now writes new items in a few multi-row inserts instead of one insert per item, so large imports finish sooner and hold the dataset lock for less time. Fixes #32637.
