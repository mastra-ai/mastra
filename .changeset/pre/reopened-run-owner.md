---
'@mastra/core': patch
'@mastra/inngest': patch
---

Fixed `workflow.createRun({ runId, resourceId })` ignoring `resourceId` when the run was still in memory. The returned run now has the `resourceId` you pass, the same as when it is loaded from storage. Reopening a run without a `resourceId` still keeps its current one.
