---
'@mastra/core': minor
---

Added an opt-in for metadata filters on span queries, span aggregates and thread rows. Storage hosts that can filter on metadata pass `allowMetadataPredicates: true` to `planSpanQuery`, `planSpanAggregate` and `planThreadRowsQuery`. Hosts that don't opt in keep rejecting these filters, as before.

In thread rows, metadata filters must be top-level `and` clauses. A thread matches when one of its traces in the window matches all of them. Metadata filters beneath `or` or `not` are rejected with `invalid_request`.

```ts
const plan = planThreadRowsQuery(
  {
    timeRange: { traces: { from, to } },
    where: { op: 'eq', left: { path: 'metadata.tier' }, right: { literal: 'gold' } },
  },
  { allowMetadataPredicates: true },
);
```
