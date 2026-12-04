import type { MastraClient } from '@mastra/client-js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { MetricsQueryFilters } from './metrics-query-filters';

/** What the Usage card's Models and Threads tabs rank. */
export type SpendDimension = 'model' | 'threadId';

export type TokenSpendData = Awaited<ReturnType<MastraClient['getMetricBreakdown']>>;

/** Input and output tokens: their estimated cost already covers cache reads and other details. */
const TOKEN_METRICS: [string, ...string[]] = ['mastra_model_total_input_tokens', 'mastra_model_total_output_tokens'];

/** Threads are many: the API ranks them and returns the top ones (models are few). */
const TOP_GROUPS = 100;

/** Tokens and estimated cost per model or per thread, ranked by tokens. */
export function useTokenSpend(
  { filters, filterKey }: Pick<MetricsQueryFilters, 'filters' | 'filterKey'>,
  dimension: SpendDimension,
): UseQueryResult<TokenSpendData> {
  const client = useMastraClient();

  return useQuery({
    queryKey: ['metrics', 'token-spend', dimension, filterKey],
    placeholderData: keepPreviousData,
    queryFn: () =>
      client.getMetricBreakdown({
        name: TOKEN_METRICS,
        groupBy: [dimension],
        aggregation: 'sum',
        orderDirection: 'DESC',
        limit: TOP_GROUPS,
        filters,
      }),
  });
}
