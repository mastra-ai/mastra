---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Evented workflows and durable agents on storage v2 now make one storage write per step start instead of two. The write that marks a step as running also updates the run's status and active path, so each step saves a transaction and a run ownership check. On Postgres this shortens every step of an agent turn.

Adapters can apply a header update together with a step write through the new `headerPatch` option of `appendWorkflowRunEntries`, reported by `supportsAppendHeaderPatch()`. Adapters that don't support it keep making the two writes.

Part of #31908.
