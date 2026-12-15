---
'@mastra/client-js': minor
---

Added `expectedItemVersion` to `updateDatasetItem()` so you can detect edits made after you read an item.

```ts
const edit = { datasetId: item.datasetId, itemId: item.id, groundTruth: '4' };
// Before
// await client.updateDatasetItem(edit);

// After
await client.updateDatasetItem({ ...edit, expectedItemVersion: item.datasetVersion });
```
