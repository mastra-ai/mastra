---
'@mastra/mssql': patch
---

Fixed `listWorkflowRuns()` ordering on MSSQL: runs are now listed newest `createdAt` first, matching every other storage adapter. Previously they were listed in insertion order, which differs from creation order when app servers' clocks disagree. This also keeps durable agent `listActiveRuns()` and `recoverActiveRuns()` from skipping a run in that case.
