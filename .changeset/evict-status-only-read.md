---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed suspended storage v1 workflow runs reading their whole snapshot just to check the status before being evicted from memory. Eviction now reads only the status. `loadWorkflowRunStatus` accepts an optional `storageVersion` to look in one store, as `loadWorkflowSnapshot` does.

Adapters report whether their status reads honor `storageVersion` with `supportsVersionedRunStatus()`. Older adapters that don't fall back to the full v1 snapshot read, so a v2 run with the same id can't change the result.
