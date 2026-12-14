---
'@mastra/core': minor
---

Added the `annotationAggregate` dashboard query source. Dashboard widgets can now read annotation aggregates (counts, averages, min/max and the share of `true` answers for boolean fields), grouped by annotation dimensions and filtered by a trace predicate.

```ts
const query = {
  source: 'annotationAggregate',
  groupBy: ['key'],
  measures: ['count', 'value.avg'],
};
```
