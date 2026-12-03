---
'@mastra/react': minor
---

Added the hooks behind the Metrics cards and dashboards, so any app can load the data and render the `@mastra/playground-ui` parts itself.

**`@mastra/react/hooks/metrics`**

- `useMetricsActivity`, `useMetricsLatency`, `useMetricsScores`, `useTokenSpend` and `useMetricsUsageTotals` load the series behind the Metrics cards.
- `useMetricsBreakdownSpans`, `useMetricsBreakdownTraces`, `useMetricsBreakdownModels` and `useMetricsDistinctIds` load the breakdown table and the distinct ids chart.
- `useMetricsTraceAggregate` and `useMetricsSpanAggregate` run trace and span aggregates. They need an `AggregateLimiterProvider` above them, which keeps at most three of a page's aggregates in flight. `MetricsProvider` from `@mastra/playground-ui` already includes one.

```tsx
import { AggregateLimiterProvider, useMetricsActivity } from '@mastra/react/hooks/metrics';

<AggregateLimiterProvider>
  <MetricsPage />
</AggregateLimiterProvider>;

const activity = useMetricsActivity(filters);
// activity.data: completed and failed runs, tokens and cost per bucket
```

**`@mastra/react/hooks/dashboards`**

`useDashboardResults` sends a dashboard widget's requests and returns their answers, with `retry` to send the failed ones again. Requests that several widgets share go out once. Like the aggregate hooks, it needs an `AggregateLimiterProvider` (or `MetricsProvider`) above it.

```tsx
import { useDashboardResults } from '@mastra/react/hooks/dashboards';
import { AggregateLimiterProvider } from '@mastra/react/hooks/metrics';

<AggregateLimiterProvider>
  <Dashboard />
</AggregateLimiterProvider>;

// In each widget
const { results, retry } = useDashboardResults(plan.requests);
```
