---
'@mastra/server': minor
---

Added `expectedItemVersion` to dataset item updates. A stale edit returns HTTP 409. Storage that cannot check the version atomically returns HTTP 501.

```ts
// PATCH /datasets/:datasetId/items/:itemId
const body = { groundTruth: '4' };
const checkedBody = { ...body, expectedItemVersion: item.datasetVersion };
```
