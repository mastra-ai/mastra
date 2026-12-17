---
'@mastra/factory': patch
---

Removed the unit from the `factory migrate --dry-run` estimate. The estimate is now just a count, and the dry-run line reads `about N left to change` instead of naming rows or projects.

- **Removed:** the `MigrationEstimateUnit` type export and the `estimate.unit` field on `MigrationEntryReport`. `estimate.rows` and `estimate.byScope` are unchanged. For the built-in board migrations, `estimate.rows` counts projects still due.
- **Removed:** the `rollout` and `estimates` fields from migration definitions. Migrations no longer declare them.
