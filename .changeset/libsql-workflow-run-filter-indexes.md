---
'@mastra/libsql': patch
---

Workflow run listings filtered by resource or status no longer scan and sort every stored run: `listWorkflowRuns` and its pagination count now use dedicated indexes on the workflow snapshot and run tables. Existing databases gain the indexes on their next initialization. The queries, their results and the public API are unchanged.

Fixes #32117.
