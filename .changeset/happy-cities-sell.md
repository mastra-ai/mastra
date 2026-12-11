---
'@mastra/core': minor
---

Added `scoreFailures` to the result of `dataset.submitExperimentResult()`. Before, a score that failed to save (for example, an invalid score or a storage without a scores domain) was only logged, so a partial upload looked complete. The result row is still saved, and `scoreFailures` lists each score that was not saved with the reason. Resubmitting the result is safe because score IDs are deterministic.

**Before**

```ts
await dataset.submitExperimentResult({ experimentId, itemId, output, scores });
// A score that failed to save was only logged
```

**After**

```ts
const { scoreFailures } = await dataset.submitExperimentResult({ experimentId, itemId, output, scores });
if (scoreFailures.length > 0) {
  // [{ scorerId: "accuracy", error: "..." }]: resubmit or report
}
```
