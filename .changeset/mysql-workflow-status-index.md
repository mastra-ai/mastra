---
'@mastra/mysql': patch
---

Improved how quickly workflow runs are found by status in MySQL. Workflow recovery looks for active runs every minute, and each check used to read every saved run of the workflow. A new default index lets it read only the runs that match.

The index is created the next time your app starts, which can take a while on a large `mastra_workflow_snapshot` table. To create it yourself at a quiet time, set `skipDefaultIndexes: true` and run the `CREATE INDEX` statement from `WorkflowsMySQL.getExportDDL()`. It needs MySQL 8.0.13 or later. On older versions a warning is logged and everything else works as before.
