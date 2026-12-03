---
'@mastra/pg': patch
---

Fixed resource- and status-filtered workflow run listings in `@mastra/pg`.

A `resourceId` filter had no index on either `mastra_workflow_snapshot` or `mastra_workflow_runs`, and a `status`-only filter had no index leading with `status`, so both scans read every stored run and sorted the matches through a temporary B-tree. The affected listings now have indexes to seek into: `(resourceId, createdAt DESC)` on both tables and `(status, createdAt DESC)` on `mastra_workflow_runs` (status on the snapshot table is an expression index written as the predicate the query already builds, so no query text changes). Fresh databases create them right after their tables; existing databases pick them up on their next `init()`, which stays idempotent. No result, result order or public API changes.

Refs #32117
