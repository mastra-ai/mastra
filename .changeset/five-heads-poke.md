---
'@mastra/core': minor
---

Added a `status` option to `dataset.finalizeExperiment()`. Pass `status: 'failed'` when your run failed, for example its setup threw or it was cancelled, so the experiment is recorded as failed instead of completed. Counts are computed the same way.

```ts
await dataset.finalizeExperiment({ experimentId, status: 'failed' });
```
