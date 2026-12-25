---
'@mastra/client-js': minor
---

Added `client.aggregateAnnotations()` for observability backends that serve annotation aggregates. Check `capabilities.annotationAggregate` before calling it.

```ts
const { rows, truncated } = await client.aggregateAnnotations({
  timeRange: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' },
  groupBy: ['key'],
  measures: ['count', 'value.avg'],
});
```

The `value.trueRate` measure (share of `true` answers for boolean fields) is part of the request type, but needs a backend version that serves it; Mastra Platform doesn't yet, and the capability flag doesn't indicate it.
