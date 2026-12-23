import type { MastraClient } from '@mastra/client-js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import { bucketPlan } from './bucket-plan';
import type { MetricsQueryFilters } from './metrics-query-filters';

type TimeSeries = Awaited<ReturnType<MastraClient['getMetricTimeSeries']>>;

/** The series the token, runs and failure-rate cards chart, with the window they cover. */
export type MetricsActivityData = {
  /** The window these series cover, which a new range keeps on screen until its own answer arrives. */
  window: { start: Date; end: Date };
  /** Total input tokens per bucket (cache reads included), with their estimated cost. */
  input: TimeSeries;
  output: TimeSeries;
  cacheRead: TimeSeries;
  /** Agent runs per bucket, one series per status. */
  runs: TimeSeries;
};

const TOKEN_METRICS = {
  input: 'mastra_model_total_input_tokens',
  output: 'mastra_model_total_output_tokens',
  cacheRead: 'mastra_model_input_cache_read_tokens',
} as const;

const AGENT_DURATION = 'mastra_agent_duration_ms';

/**
 * Tokens, cost and agent runs over the page's window, in the API's buckets for that window.
 * Keeps the previous range on screen while a new one loads (`isPlaceholderData`).
 */
export function useMetricsActivity({
  filters,
  filterKey,
  timestamp,
}: Pick<MetricsQueryFilters, 'filters' | 'filterKey' | 'timestamp'>): UseQueryResult<MetricsActivityData> {
  const client = useMastraClient();
  const { interval } = bucketPlan(timestamp.start, timestamp.end);

  return useQuery({
    queryKey: ['metrics', 'activity', filterKey, interval],
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<MetricsActivityData> => {
      const sum = (name: string) => client.getMetricTimeSeries({ name: [name], interval, aggregation: 'sum', filters });
      const [input, output, cacheRead, runs] = await Promise.all([
        sum(TOKEN_METRICS.input),
        sum(TOKEN_METRICS.output),
        sum(TOKEN_METRICS.cacheRead),
        client.getMetricTimeSeries({
          name: [AGENT_DURATION],
          interval,
          aggregation: 'count',
          groupBy: ['status'],
          filters,
        }),
      ]);
      return { window: timestamp, input, output, cacheRead, runs };
    },
  });
}
