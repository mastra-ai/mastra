---
'@mastra/core': minor
'@mastra/playground-ui': patch
'@mastra/client-js': patch
'@mastra/react': patch
'@mastra/server': patch
---

Added the `annotationAggregate` dashboard query source. Dashboard widgets can now read annotation aggregates (counts, averages, min/max and the share of `true` answers for boolean fields), grouped by annotation or trace dimensions and filtered by a trace predicate.

```ts
const query = {
  source: 'annotationAggregate',
  groupBy: ['key'],
  measures: ['count', 'value.avg'],
};
```
