---
'@mastra/client-js': minor
---

Added a `status` option to `client.finalizeExperiment()` so a run that failed or was cancelled is recorded as `failed`. Servers that predate the option ignore it and record `completed`.

```ts
await client.finalizeExperiment({ datasetId, experimentId, status: 'failed' });
```
