---
'@mastra/mysql': patch
---

Improved how quickly workflow runs are found by status in MySQL. Workflow recovery looks for active runs every minute, and each check used to read every saved run of the workflow. A new default index lets it read only the runs that match.

The index is created the next time your app starts, along with a hidden `snapshot_status` column that it uses. Runs can still be saved while it builds, but startup waits for it, which can take a while on a large `mastra_workflow_snapshot` table. If the table is busy, for example because of a long transaction, a warning is logged and the next startup tries again. To create it yourself, set `skipDefaultIndexes: true` and run the two `snapshot_status` statements from `WorkflowsMySQL.getExportDDL()`. It needs MySQL 8.0.23 or later. On older versions a warning is logged and everything else works as before.
