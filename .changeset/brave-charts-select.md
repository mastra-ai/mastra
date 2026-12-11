---
'@mastra/playground-ui': minor
---

Dashboard charts can now select a time range. Pass `onRangeSelect` to `StatelessWidget` and users can drag across two or more buckets of a timeseries or scores chart, e.g. to narrow the page's range to that span, as on the Traces histogram. It is called on release with the span from the first bucket's start to the last one's end, kept inside the page's window. A click on one bucket still opens its drilldown. Without `onRangeSelect`, charts don't offer the drag.

```tsx
<DashboardRenderer
  definition={definition}
  scope="project"
  renderWidget={widget => (
    <StatelessWidget
      {...widget}
      env={env}
      state={state}
      onStateChange={setState}
      results={results}
      onRetry={retry}
      onRangeSelect={({ from, to }) => setCustomRange({ from, to })}
    />
  )}
/>
```

`MetricsLineChart` takes a new `onZoom` prop, like `MetricsStackedBarChart`: drag across points to get the first and last selected row indices.
