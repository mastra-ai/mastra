---
'@mastra/client-js': minor
---

Added `scoreFailures` to the `submitExperimentResult()` response type. It lists the scores that could not be saved, with the reason for each, so you can resubmit or report them. The field is optional: servers older than this release don't send it, and a missing field means it's unknown whether every score was saved.

```ts
const { scoreFailures } = await client.submitExperimentResult({
  datasetId,
  experimentId,
  itemId,
  output,
  scores,
});
if (scoreFailures === undefined) {
  // The server predates scoreFailures
} else if (scoreFailures.length > 0) {
  // Resubmit or report these scores
}
```
