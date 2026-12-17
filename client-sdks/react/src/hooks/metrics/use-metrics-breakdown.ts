import type {
  AggregateSpansArgs,
  AggregateSpansResponse,
  AggregateTracesArgs,
  AggregateTracesResponse,
} from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import type { MetricsQueryFilters } from './metrics-query-filters';
import { AGGREGATE_PRIORITY } from './request-limiter';
import { useMetricsSpanAggregate } from './use-metrics-span-aggregate';
import { useMetricsTraceAggregate } from './use-metrics-trace-aggregate';
import { useMetricsUsageTotals } from './use-metrics-usage-totals';
import type { UsageTotalsData, UsageTotalsOptions } from './use-metrics-usage-totals';

type AggregateResponse = AggregateTracesResponse | AggregateSpansResponse;
type PageFilters = Pick<MetricsQueryFilters, 'filters' | 'filterKey'>;
type UsageRequests = { current: UsageTotalsOptions; previous: UsageTotalsOptions };

/** What one breakdown tab's rows are built from, current window and previous. */
export type MetricsBreakdownData = {
  /** Count, errors and latency per row, from trace or span aggregates (none on the Models tab). */
  aggregate?: AggregateResponse;
  /** Tokens and cost per row. */
  usage?: UsageTotalsData;
  /** Model spans per row (Models tab). */
  spans?: UsageTotalsData;
  /** Rows naming each thread's resource (Threads tab); the table doesn't wait for them. */
  resources?: AggregateTracesResponse;
  /** The previous window's answers, once they all arrived; `undefined` while one loads or if one failed. */
  previous?: { aggregate?: AggregateResponse; usage?: UsageTotalsData; spans?: UsageTotalsData };
};

/**
 * A breakdown tab as the host renders it: its skeleton while `isLoading`, its error part on `error`, and
 * the previous rows dimmed while `isUpdating`.
 */
export type MetricsBreakdown = {
  /** `undefined` while `isLoading`. */
  data?: MetricsBreakdownData;
  isLoading: boolean;
  /** A new scope's aggregate is loading: `data` holds the previous one. */
  isUpdating: boolean;
  /** Set once the current window's requests have all settled and one failed. */
  error?: Error;
  /** Sends the failed requests again. */
  retry: () => void;
};

type Settling = Pick<UseQueryResult, 'isLoading' | 'isFetching' | 'isError' | 'error' | 'refetch'>;

/**
 * One request failing says nothing about the others, which may still be running: the failure is
 * reported only once they have all settled, or Retry, which re-sends only the failed ones, cannot
 * recover a tab whose remaining request is still in flight. A new scope keeps the previous answer on
 * screen, so `isLoading` is false there while `isFetching` is not. The previous window never holds
 * the table up.
 */
function breakdownOf(
  current: {
    aggregate?: UseQueryResult<AggregateResponse>;
    usage?: UseQueryResult<UsageTotalsData>;
    spans?: UseQueryResult<UsageTotalsData>;
  },
  previous: Settling[],
  previousData: MetricsBreakdownData['previous'],
  resources?: AggregateTracesResponse,
): MetricsBreakdown {
  const queries: Settling[] = [current.aggregate, current.usage, current.spans].filter(q => q !== undefined);
  const isLoading = queries.some(q => q.isLoading);
  const failed = !queries.some(q => q.isFetching) && queries.some(q => q.isError);
  const retry = () => queries.forEach(q => q.isError && void q.refetch());
  const isUpdating = current.aggregate?.isPlaceholderData === true;
  if (failed) {
    return { isLoading, isUpdating, error: queries.find(q => q.error)?.error ?? undefined, retry };
  }
  if (isLoading) return { isLoading, isUpdating, retry };
  const previousSettled = previous.every(q => !q.isLoading && !q.isError);
  return {
    data: {
      aggregate: current.aggregate?.data,
      usage: current.usage?.data,
      spans: current.spans?.data,
      resources,
      previous: previousSettled ? previousData : undefined,
    },
    isLoading,
    isUpdating,
    retry,
  };
}

/** The requests behind an Agents, Workflows or Tools tab: span aggregates, with tokens and cost on the Agents tab. */
export type MetricsBreakdownSpansRequests = {
  aggregate: AggregateSpansArgs;
  previousAggregate: AggregateSpansArgs;
  /** Tokens and cost; only agents have them, so the others pass `enabled: false`. */
  usage: UsageRequests;
};

/** An Agents, Workflows or Tools breakdown tab, through the page's aggregate limiter. */
export function useMetricsBreakdownSpans(
  filters: PageFilters,
  { aggregate, previousAggregate, usage }: MetricsBreakdownSpansRequests,
): MetricsBreakdown {
  const current = useMetricsSpanAggregate(aggregate);
  // The previous window is sent last, so the table never waits on it.
  const previous = useMetricsSpanAggregate(previousAggregate, { priority: AGGREGATE_PRIORITY.last });
  const totals = useMetricsUsageTotals(filters, usage.current);
  const previousUsage = useMetricsUsageTotals(filters, usage.previous);
  const withUsage = usage.current.enabled !== false;
  return breakdownOf(
    { aggregate: current, usage: withUsage ? totals : undefined },
    withUsage ? [previous, previousUsage] : [previous],
    { aggregate: previous.data, usage: withUsage ? previousUsage.data : undefined },
  );
}

/** The requests behind a Projects, Environments or Threads tab: trace aggregates, with tokens and cost. */
export type MetricsBreakdownTracesRequests = {
  aggregate: AggregateTracesArgs;
  previousAggregate: AggregateTracesArgs;
  usage: UsageRequests;
  /**
   * Rows naming each thread's resource. On an organization-wide page the threads aggregate groups by
   * project, so the resources take this request of their own.
   */
  resources: AggregateTracesArgs;
  /** Where the Threads tab reads each thread's resource: `resources`, or the threads `aggregate` itself. Other tabs name none. */
  resourcesFrom?: 'resources' | 'aggregate';
};

/** A Projects, Environments or Threads breakdown tab, through the page's aggregate limiter. */
export function useMetricsBreakdownTraces(
  filters: PageFilters,
  { aggregate, previousAggregate, usage, resources, resourcesFrom }: MetricsBreakdownTracesRequests,
): MetricsBreakdown {
  const current = useMetricsTraceAggregate(aggregate);
  // The previous window is sent last, so the table never waits on it.
  const previous = useMetricsTraceAggregate(previousAggregate, { priority: AGGREGATE_PRIORITY.last });
  const resourceRows = useMetricsTraceAggregate(resources, { enabled: resourcesFrom === 'resources' });
  const totals = useMetricsUsageTotals(filters, usage.current);
  const previousUsage = useMetricsUsageTotals(filters, usage.previous);
  const threadRows = { resources: resourceRows.data, aggregate: current.data };
  return breakdownOf(
    { aggregate: current, usage: totals },
    [previous, previousUsage],
    { aggregate: previous.data, usage: previousUsage.data },
    resourcesFrom && threadRows[resourcesFrom],
  );
}

/** The requests behind the Models tab: model usage from metrics, which answer every page filter. */
export type MetricsBreakdownModelsRequests = {
  usage: UsageRequests;
  spans: UsageRequests;
};

/** The Models breakdown tab: tokens, cost and model spans per model. */
export function useMetricsBreakdownModels(
  filters: PageFilters,
  { usage, spans }: MetricsBreakdownModelsRequests,
): MetricsBreakdown {
  const totals = useMetricsUsageTotals(filters, usage.current);
  const spanTotals = useMetricsUsageTotals(filters, spans.current);
  const previousUsage = useMetricsUsageTotals(filters, usage.previous);
  const previousSpans = useMetricsUsageTotals(filters, spans.previous);
  return breakdownOf({ usage: totals, spans: spanTotals }, [previousUsage, previousSpans], {
    usage: previousUsage.data,
    spans: previousSpans.data,
  });
}
