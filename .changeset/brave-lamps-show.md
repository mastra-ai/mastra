---
'@mastra/playground-ui': minor
---

Added dashboard widgets built on annotation aggregates. They apply the page's filters, compare against the previous window, note when the row limit cut a chart or table short, and stay hidden when the observability backend doesn't support annotation aggregates.

A widget reads annotations through a query with `source: 'annotationAggregate'` (the `DashboardQuery` type from `@mastra/client-js`):

```json
{
  "id": "helpful",
  "source": "annotationAggregate",
  "where": { "key": "helpful" },
  "measures": ["count", "value.avg"],
  "compare": "previousWindow"
}
```
