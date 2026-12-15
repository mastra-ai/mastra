---
'@mastra/core': minor
---

Added `expectedItemVersion` to `dataset.updateItem()`. If the item has changed since you read it, the update fails with `DATASET_ITEM_VERSION_CONFLICT`.

```diff
- await dataset.updateItem({ itemId: item.id, groundTruth: '4' })
+ await dataset.updateItem({ itemId: item.id, groundTruth: '4', expectedItemVersion: item.datasetVersion })
```
