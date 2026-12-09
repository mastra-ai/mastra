---
'@mastra/pg': patch
---

Made deleting many dataset items at once much faster on PostgreSQL. Bulk deletes now remove all selected items in one database write instead of two writes per item, so they finish sooner and hold the dataset lock for less time.
