---
'@mastra/libsql': minor
---

Added support for rejecting stale dataset item edits on LibSQL. Pass the version you reviewed to `dataset.updateItem()` to prevent overwriting newer changes.

```ts
// Before
// await dataset.updateItem({ itemId: item.id, groundTruth: '4' });

// After, save only if the reviewed version is still current
await dataset.updateItem({ itemId: item.id, groundTruth: '4', expectedItemVersion: item.datasetVersion });
```
