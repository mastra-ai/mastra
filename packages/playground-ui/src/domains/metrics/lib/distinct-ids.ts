import type { AggregateTracesArgs } from '@mastra/client-js';
import type { MetricsDistinctIdsRequests } from '@mastra/react/hooks/metrics';
import type { TraceAggregateScope } from './aggregate-gates';
import { CHART_COLORS } from './chart-colors';
import { TRACE_AGGREGATE_SERIES_LIMIT } from './trace-aggregate';

/** Most apps set resource and thread ids (through memory); few set user and session ids. */
export const DISTINCT_IDS = [
  { measure: 'countDistinct.resourceId', dataKey: 'resources', label: 'Resources', color: CHART_COLORS.sky },
  { measure: 'countDistinct.threadId', dataKey: 'threads', label: 'Threads', color: CHART_COLORS.green },
  { measure: 'countDistinct.userId', dataKey: 'users', label: 'Users', color: CHART_COLORS.violet },
  { measure: 'countDistinct.sessionId', dataKey: 'sessions', label: 'Sessions', color: CHART_COLORS.teal },
] as const;

const MEASURES: AggregateTracesArgs['measures'] = DISTINCT_IDS.map(id => id.measure);

/** The distinct ids card's requests over a trace aggregate scope (`traceAggregateGate`), for `useMetricsDistinctIds`. */
export function distinctIdsRequests({ timeRange, where, interval }: TraceAggregateScope): MetricsDistinctIdsRequests {
  return {
    series: { timeRange, where, interval, measures: MEASURES, limit: TRACE_AGGREGATE_SERIES_LIMIT },
    // Bucket counts can't be added up: an id active in two buckets would count twice.
    totals: { timeRange, where, measures: MEASURES },
  };
}
