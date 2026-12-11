---
'@mastra/client-js': minor
---

Added `scoreErrors` to the `submitExperimentResult()` response type. It lists the scores that could not be saved, with the reason for each, so you can resubmit or report them.

```ts
const { scoreErrors } = await client.submitExperimentResult({
  datasetId,
  experimentId,
  itemId,
  output,
  scores,
});
```
