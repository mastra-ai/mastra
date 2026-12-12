---
'@mastra/pg': patch
---

Fixed resource- and status-filtered workflow run listings in `@mastra/pg`.

A `resourceId` filter had no index leading with `resourceId` on `mastra_workflow_snapshot` or `mastra_workflow_runs`, and a `status`-only filter had no index leading with `status` on either table, so those listings used an index that could not narrow the rows — or none at all — and sorted their matches themselves. They now have indexes to seek into: `(resourceId, "createdAt" DESC)` on both tables and `(status, "createdAt" DESC)` on `mastra_workflow_runs`; the snapshot table's status index is written as the expression the query already builds, so no query text changes. Listings that also filter by workflow name or thread id keep the indexes they had, and results, their order and the public API are unchanged — PostgreSQL still merges the storage v1 and v2 branches and orders the merged result.

Fresh databases create the indexes with their tables; existing databases pick them up on their next `init()`, which stays idempotent. Initialization now also reconciles those indexes with `indexes` entries configured under the same name: a configured index matching the built-in definition wins, a `unique: true` configuration that an existing non-unique index would block fails with manual migration guidance instead of leaving duplicates accepted, and one name claimed by two different definitions throws instead of initialization silently picking one.

Refs #32117
