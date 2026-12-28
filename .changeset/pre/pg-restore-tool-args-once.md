---
'@mastra/pg': patch
---

Fixed `getWorkflowRunById` and `listWorkflowRuns` dropping a field from a tool call in a saved run. This happened when the tool call had its own `__argsKeys` field with the same shape as the key order that the adapter saves, such as `{ keys: null }`. The saved data was not changed, so existing runs now load in full.
