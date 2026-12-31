---
'@mastra/mysql': patch
---

MySQL now supports the `workflowSnapshot` retention policy, so old workflow runs can be pruned like on PostgreSQL and LibSQL. The first prune with the policy creates an `updatedAt` index so batched deletes don't scan the table.
