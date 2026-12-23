import type { MastraClient } from '@mastra/client-js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import { bucketPlan } from './bucket-plan';
import type { ApiInterval } from './bucket-plan';
import type { MetricsQueryFilters } from './metrics-query-filters';

export type LatencyEntity = 'agents' | 'workflows' | 'tools';

/** P50, P95 and P99 durations, in the API's own buckets, with the window and interval they cover. */
export type MetricsLatencyData = {
  window: { start: Date; end: Date };
  interval: ApiInterval;
  percentiles: Awaited<ReturnType<MastraClient['getMetricPercentiles']>>;
};

const DURATION: Record<LatencyEntity, string> = {
  agents: 'mastra_agent_duration_ms',
  workflows: 'mastra_workflow_duration_ms',
  tools: 'mastra_tool_duration_ms',
};

/**
 * P50, P95 and P99 duration of agent runs, workflow runs or tool calls. Percentiles can't be merged
 * across buckets, so the chart keeps the API's own 1h or 1d buckets.
 */
export function useMetricsLatency(
  { filters, filterKey, timestamp }: Pick<MetricsQueryFilters, 'filters' | 'filterKey' | 'timestamp'>,
  entity: LatencyEntity,
): UseQueryResult<MetricsLatencyData> {
  const client = useMastraClient();
  const { interval } = bucketPlan(timestamp.start, timestamp.end);

  return useQuery({
    queryKey: ['metrics', 'latency-percentiles', entity, filterKey, interval],
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<MetricsLatencyData> => {
      const percentiles = await client.getMetricPercentiles({
        name: DURATION[entity],
        percentiles: [0.5, 0.95, 0.99],
        interval,
        filters,
      });
      return { window: timestamp, interval, percentiles };
    },
  });
}
