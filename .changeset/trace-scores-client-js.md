---
'@mastra/client-js': minor
---

Added `listScoresByTrace()`: a trace's scores whichever of its spans they were saved on. `listScoresBySpan()` is unchanged. `getObservabilityCapabilities()` reports `traceScores: true` on servers that have it. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336).

```ts
const { scores, pagination } = await mastraClient.listScoresByTrace({ traceId: 'trace-123', page: 0, perPage: 20 });
```
