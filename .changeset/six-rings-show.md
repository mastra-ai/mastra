---
'@mastra/platform': minor
---

**Failed runs:** `dataset.finalizeExperiment()` on Platform datasets takes `status: 'failed'`, so a run that failed or was cancelled doesn't look successful in Studio. Mastra Platform records `completed` until it upgrades to a `@mastra/core` and `@mastra/server` release that accepts `status`.

```ts
await dataset.finalizeExperiment({ experimentId, status: 'failed' });
```

**Retries:** dataset requests that are safe to repeat are now retried when the connection fails or the Platform answers with a server error, and every request is retried on `429`. Result submissions keep retrying for up to a minute, so a short outage no longer loses a result from a long experiment run. Calls that could create a duplicate, such as `addItem` or `createExperiment` without an `id`, are still sent once.
