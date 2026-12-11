---
'@mastra/platform': minor
---

Added `scoreFailures` to the result of `PlatformDataset.submitExperimentResult()`. When the Platform saves the result but can't confirm its scores were stored (for example, the organization is paused on quota), the call now resolves with the row currently stored for that item and attempt and lists every scorer submitted in that call in `scoreFailures`. If another submission for the same item and attempt replaced the row in the meantime, the returned row is that submission's. Before, it threw an error even though the result was saved. Some of those scores may have been stored. Resubmitting the result sends the same score IDs.

**Before**

```ts
try {
  await dataset.submitExperimentResult({ experimentId, itemId, output, scores, completedAt: new Date() });
} catch (error) {
  // MastraPlatformError with status 502, although the result was saved
}
```

**After**

```ts
const { scoreFailures } = await dataset.submitExperimentResult({
  experimentId,
  itemId,
  output,
  scores,
  completedAt: new Date(),
});
if (scoreFailures.length > 0) {
  // Resubmit to retry the scores, or report them
}
```
