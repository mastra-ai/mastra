---
'@mastra/platform': minor
---

`PlatformDataset.submitExperimentResult()` now returns `scoreErrors`. When the Platform saves the result but can't confirm its scores were stored (for example, the organization is paused on quota), the call resolves with the saved result and lists every submitted scorer in `scoreErrors` instead of throwing a 502. Some of those scores may have been stored; resubmitting the result is safe because score IDs are deterministic.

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
