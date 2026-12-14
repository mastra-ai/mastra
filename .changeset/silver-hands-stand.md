---
'@mastra/client-js': minor
'@mastra/playground-ui': patch
'@mastra/react': patch
'@mastra/server': patch
'@mastra/core': patch
---

Added `client.aggregateAnnotations()` for observability backends that serve annotation aggregates. Check `capabilities.annotationAggregate` before calling it.

```ts
const { rows, truncated } = await client.aggregateAnnotations({
  timeRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' },
  groupBy: ['key'],
  measures: ['count', 'value.trueRate'],
});
```
