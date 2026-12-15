---
'@mastra/client-js': minor
---

Added `expectedItemVersion` to `updateDatasetItem()` so you can reject edits based on an outdated item.

```diff
- await client.updateDatasetItem(edit)
+ await client.updateDatasetItem({ ...edit, expectedItemVersion: item.datasetVersion })
```
