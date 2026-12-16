import type { DatasetExperiment } from '@mastra/client-js';
import type { GetMetricBreakdownResponse } from '@mastra/core/storage';
import { useQuery } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraQueryOptions } from '../shared/query-options';
import { INPUT_TOKEN_METRIC, OUTPUT_TOKEN_METRIC, isJudgeGroup } from './usage-accumulator';

const AGENT_DURATION_METRIC = 'mastra_agent_duration_ms';

export interface ExperimentMetrics {
  totalTokens: number | null;
  estimatedCost: number | null;
  costUnit: string | null;
  avgAgentDurationMs: number | null;
  agentRuns: number | null;
}

/** Totals of the groups that are not an LLM judge's; null when there is no such group. */
function sumWithoutJudges(response: GetMetricBreakdownResponse) {
  const groups = response.groups.filter(group => !isJudgeGroup(group));
  const costs = groups.flatMap(group => (group.estimatedCost == null ? [] : [group.estimatedCost]));
  const costUnits = new Set(groups.flatMap(group => (group.costUnit ? [group.costUnit] : [])));
  return {
    value: groups.length > 0 ? groups.reduce((total, group) => total + group.value, 0) : null,
    estimatedCost: costs.length > 0 ? costs.reduce((total, cost) => total + cost, 0) : null,
    costUnit: costUnits.size === 1 ? [...costUnits][0]! : null,
  };
}

interface UseExperimentMetricsArgs {
  experimentId: string | undefined;
  experimentStatus: DatasetExperiment['status'] | undefined;
  /** Whether the observability store can serve metrics; no requests are made when false. */
  supportsMetrics: boolean;
  queryOptions?: MastraQueryOptions<ExperimentMetrics>;
}

/**
 * Experiment-scoped metrics (tokens, cost, avg agent latency), without the scorers' LLM judge calls.
 * Filters only by experimentId — no time window, since the experiment already bounds the row set.
 * Polls every 2 seconds while the experiment is running or pending.
 *
 * Does not guard on empty ids; pass `queryOptions: { enabled }` to skip the fetch.
 */
export const useExperimentMetrics = ({
  experimentId,
  experimentStatus,
  supportsMetrics,
  queryOptions,
}: UseExperimentMetricsArgs) => {
  const client = useMastraClient();
  const isEnabled = Boolean(experimentId) && supportsMetrics;
  const isActive = experimentStatus === 'running' || experimentStatus === 'pending';

  const query = useQuery({
    queryKey: ['experiment-metrics', experimentId],
    refetchInterval: isActive ? 2000 : false,
    queryFn: async (): Promise<ExperimentMetrics> => {
      // `enabled` already guards this; the check exists to narrow the type.
      if (!experimentId) throw new Error('experimentId is required');
      // A judge runs in its own trace, so grouping by the trace's root entity keeps its calls apart.
      const sumOf = async (name: string[], aggregation: 'sum' | 'count') =>
        sumWithoutJudges(
          await client.getMetricBreakdown({
            name,
            aggregation,
            groupBy: ['rootEntityType'],
            filters: { experimentId },
          }),
        );

      const [tokens, duration, runs] = await Promise.all([
        sumOf([INPUT_TOKEN_METRIC, OUTPUT_TOKEN_METRIC], 'sum'),
        sumOf([AGENT_DURATION_METRIC], 'sum'),
        sumOf([AGENT_DURATION_METRIC], 'count'),
      ]);

      return {
        totalTokens: tokens.value,
        estimatedCost: tokens.estimatedCost,
        costUnit: tokens.costUnit,
        avgAgentDurationMs: duration.value !== null && runs.value ? duration.value / runs.value : null,
        agentRuns: runs.value,
      };
    },
    ...queryOptions,
  });

  return { data: query.data, isLoading: query.isLoading, isEnabled };
};
