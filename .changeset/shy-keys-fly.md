---
'@mastra/core': minor
---

Added an optional `expectedItemVersion` to `dataset.updateItem()`. A stale edit raises `DATASET_ITEM_VERSION_CONFLICT` without changing the item or advancing the dataset version. Edits to other items still succeed.

```ts
// Before
// await dataset.updateItem({ itemId: item.id, groundTruth: '4' });

// After, save only if the reviewed version is still current
await dataset.updateItem({ itemId: item.id, groundTruth: '4', expectedItemVersion: item.datasetVersion });
```
