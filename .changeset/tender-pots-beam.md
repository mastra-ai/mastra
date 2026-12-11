---
'@mastra/platform': minor
---

Added `scoreErrors` to the result of `PlatformDataset.submitExperimentResult()`. When the Platform saves the result but can't confirm its scores were stored (for example, the organization is paused on quota), the call now resolves with the saved result and lists every submitted scorer in `scoreErrors`. Before, it threw an error even though the result was saved. Some of those scores may have been stored. Resubmitting the result is safe because score IDs are deterministic.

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
const { scoreErrors } = await dataset.submitExperimentResult({
  experimentId,
  itemId,
  output,
  scores,
  completedAt: new Date(),
});
if (scoreErrors.length > 0) {
  // Resubmit to retry the scores, or report them
}
```
