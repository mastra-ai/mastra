---
'@mastra/playground-ui': minor
---

The Metrics cards no longer fetch data. Your app calls the metrics hooks from `@mastra/react/hooks/metrics` and passes what they load in. Each card is now a frame (title, menu, actions and total) that you render in every state of the request, with its body inside: `XxxCardBodySkeleton` while it loads, `ChartCardError` when it failed, `XxxCardBody` with the data. The frame stays on screen between those states, so an open menu stays open while the card loads.

**Cards**

| Card              | Hook from `@mastra/react/hooks/metrics`          | Total, from `domains/metrics/lib/card-totals` |
| ----------------- | ------------------------------------------------ | --------------------------------------------- |
| `TokenUsageCard`  | `useMetricsActivity`                             | `tokenUsageTotal`                             |
| `AgentRunsCard`   | `useMetricsActivity`                             | `agentRunsTotal`                              |
| `FailureRateCard` | `useMetricsActivity`                             | `failureRateTotal`                            |
| `LatencyCard`     | `useMetricsLatency`                              | `latencyTotal`                                |
| `TraceVolumeCard` | `useTraceVolumeMetrics`                          | `traceVolumeTotal`                            |
| `UsageCard`       | `useTokenUsageByAgentMetrics` or `useTokenSpend` | `usageTotal`                                  |
| `ScoresCard`      | `useMetricsScores`                               | none                                          |

- While the request loads, pass `total={<ChartCardTotalSkeleton />}`. When it failed, pass no total.
- `AgentRunsCard` no longer switches to the failure rate itself. Hold the view, and render `FailureRateCard` with `titleMenu` set to `AGENT_RUNS_VIEWS` when the user picks it.
- Wrap the card in `CardUpdating` with the query's `isPlaceholderData`: the card dims while a new range loads over the old one.

```tsx
// Before
<TokenUsageCard onViewTraces={openTraces} onTimeRangeClick={openRange} />;

// After
import { useMetricsActivity } from '@mastra/react/hooks/metrics';
import { CardUpdating } from '@mastra/playground-ui/domains/metrics/components/card-updating';
import { ChartCardTotalSkeleton } from '@mastra/playground-ui/domains/metrics/components/chart-card';
import { ChartCardError } from '@mastra/playground-ui/domains/metrics/components/chart-card-error';
import {
  TokenUsageCard,
  TokenUsageCardBody,
  TokenUsageCardBodySkeleton,
  type TokenUsageView,
} from '@mastra/playground-ui/domains/metrics/components/token-usage-card';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { tokenUsageTotal } from '@mastra/playground-ui/domains/metrics/lib/card-totals';

function TokenUsage() {
  const [view, setView] = useState<TokenUsageView>('tokens');
  const activity = useMetricsActivity(useMetricsFilters());
  return (
    <CardUpdating updating={activity.isPlaceholderData}>
      <TokenUsageState activity={activity} view={view} onViewChange={setView} onViewTraces={openTraces} />
    </CardUpdating>
  );
}

function TokenUsageState({ activity, ...card }) {
  if (activity.isPending) {
    return (
      <TokenUsageCard {...card} total={<ChartCardTotalSkeleton />}>
        <TokenUsageCardBodySkeleton view={card.view} />
      </TokenUsageCard>
    );
  }
  if (activity.isError) {
    return (
      <TokenUsageCard {...card}>
        <ChartCardError />
      </TokenUsageCard>
    );
  }
  return (
    <TokenUsageCard {...card} total={tokenUsageTotal(activity.data, card.view)}>
      <TokenUsageCardBody activity={activity.data} view={card.view} onTimeRangeClick={openRange} />
    </TokenUsageCard>
  );
}
```

**Breakdown and distinct ids**

- `BreakdownCard` is removed. Render `BreakdownFrame` (title and tab menu) with `BreakdownTable`, `BreakdownTableSkeleton`, `ChartCardError` or `BreakdownUnsupportedFilter` inside. Load the open tab with `useMetricsBreakdownSpans`, `useMetricsBreakdownTraces` or `useMetricsBreakdownModels`, built from `breakdownSpansRequests`, `breakdownTracesRequests` and `breakdownModelsRequests`. Keep the table's sort and page with `useBreakdownTableState`.
- `DistinctIdsCard` takes the loaded `totals` and `series`. Load them with `useMetricsDistinctIds(distinctIdsRequests(scope))`, where `scope` comes from `traceAggregateGate(capabilities, filters)`. Render `DistinctIdsCardSkeleton` while the totals load and `DistinctIdsCardError` when they failed.

**Hooks and helpers**

- `useMetricsActivity`, `useMetricsLatency`, `useMetricsScores`, `useTokenSpend`, `useMetricsUsageTotals` and `AggregateLimiterProvider` moved to `@mastra/react/hooks/metrics`. The other `@mastra/react` metrics hooks are no longer re-exported from `@mastra/playground-ui/domains/metrics/hooks`.
- `useMetricsLayout` is replaced by `metricsLayout(capabilities)`, and the trace retention for the date picker by `traceRetentionMinDate(capabilities)`. Both live in `domains/metrics/lib/aggregate-gates`, and you load the capabilities with `useObservabilityCapabilities` from `@mastra/react/hooks/capabilities`.
- `MetricsTimeRangeChip` takes the earliest day a custom range may start on as `minDate`.

```tsx
// Before
<MetricsTimeRangeChip />;

// After
const { data: capabilities } = useObservabilityCapabilities();
<MetricsTimeRangeChip minDate={traceRetentionMinDate(capabilities)} />;
```
