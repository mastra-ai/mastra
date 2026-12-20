---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed suspended storage v1 workflow runs reading their whole snapshot just to check the status before being evicted from memory. Eviction now reads only the status. `loadWorkflowRunStatus` accepts an optional `storageVersion` to look in one store, as `loadWorkflowSnapshot` does.
