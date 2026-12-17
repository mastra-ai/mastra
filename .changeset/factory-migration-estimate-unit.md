---
'@mastra/factory': minor
---

Removed the unit from the `factory migrate --dry-run` estimate. The estimate is now just a count, and the dry-run line reads `about N left to change` instead of naming rows or projects.

- **Removed:** the `MigrationEstimateUnit` type export and the `estimate.unit` field on `MigrationEntryReport`. `estimate.rows` and `estimate.byScope` are unchanged. For the built-in board migrations, `estimate.rows` counts projects still due.
- **Removed:** the `rollout` and `estimates` fields from migration definitions. Factory no longer reads them.

If you read the unit from a dry-run report, use the count on its own:

```ts
// Before
if (entry.estimate) {
  const { rows, unit } = entry.estimate;
  console.log(`about ${rows} ${unit} left to change`);
}

// After
if (entry.estimate) console.log(`about ${entry.estimate.rows} left to change`);
```
