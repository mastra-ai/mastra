---
'@mastra/core': minor
---

Added a `status` option to `dataset.finalizeExperiment()` so a caller-driven run that failed or was cancelled is recorded as `failed` instead of `completed`. Counts are computed the same way, and items the run never reached count as skipped. Finalizing an experiment that is already finalized still returns it unchanged.

```ts
await dataset.finalizeExperiment({ experimentId, status: 'failed' });
```
