---
'@mastra/server': minor
---

Added `expectedItemVersion` to dataset item updates. A stale edit returns HTTP 409. The server returns HTTP 501 without saving if Core or the storage adapter cannot check the version atomically.

```ts
// PATCH /datasets/:datasetId/items/:itemId
const body = { groundTruth: '4' };
const checkedBody = { ...body, expectedItemVersion: item.datasetVersion };
```
