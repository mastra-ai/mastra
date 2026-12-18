---
'@mastra/core': minor
---

Added the `annotationAggregate` dashboard query source. Dashboard widgets can now read annotation aggregates (counts, distinct traces, and averages, minimums and maximums of continuous answers), grouped by annotation dimensions and filtered by a trace predicate.

```ts
const query = {
  source: 'annotationAggregate',
  groupBy: ['key'],
  measures: ['count', 'value.avg'],
};
```

The schema also accepts `value.trueRate`, the share of `true` answers for boolean fields. Widgets using it need an observability backend that serves it; Mastra Platform doesn't yet.
