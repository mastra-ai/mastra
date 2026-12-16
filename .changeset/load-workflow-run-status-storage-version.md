---
'@mastra/core': minor
'@mastra/pg': patch
'@mastra/libsql': patch
---

Added an optional `storageVersion` argument to `loadWorkflowRunStatus()`, so the status of one storage version of a run can be read when both stores hold the same run id. Without it the current behaviour is unchanged: storage v2 first, then storage v1.

```ts
const workflows = await storage.getStore('workflows');
const status = await workflows?.loadWorkflowRunStatus({ workflowName: 'my-workflow', runId, storageVersion: 1 });
```

`@mastra/pg` and `@mastra/libsql` support the new argument and now require `@mastra/core` `>=1.90.0-0`.
