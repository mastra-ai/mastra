---
'@mastra/client-js': minor
---

Added `scoreFailures` to the `submitExperimentResult()` response type. It lists the scores that could not be saved, with the reason for each, so you can resubmit or report them.

```ts
const { scoreFailures } = await client.submitExperimentResult({
  datasetId,
  experimentId,
  itemId,
  output,
  scores,
});
```
