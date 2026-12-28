import type { MastraClient } from '@mastra/client-js';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import { bucketPlan } from './bucket-plan';
import type { ApiInterval } from './bucket-plan';
import type { MetricsQueryFilters } from './metrics-query-filters';

/** A scorer found among the range's recent scores, with its average over the range and per bucket. */
export type MetricsScorerData = {
  scorerId: string;
  name: string;
  aggregate: Awaited<ReturnType<MastraClient['getScoreAggregate']>>;
  timeSeries: Awaited<ReturnType<MastraClient['getScoreTimeSeries']>>;
};

/** Every scorer with results in the window, sorted by id, with the window and interval they cover. */
export type MetricsScoresData = {
  window: { start: Date; end: Date };
  interval: ApiInterval;
  scorers: MetricsScorerData[];
};

/** How many recent scores to read to find the scorers in the range (the API's page limit). */
const DISCOVERY_PAGE_SIZE = 100;

/**
 * Average score per scorer over the range, and per bucket of the API's own 1h or 1d buckets
 * (averages can't be merged across buckets). Score queries need a scorer id, and Platform's
 * observability API can't list scorers, so the scorers come from the most recent scores in the
 * range: a scorer with no result among them is left out.
 */
export function useMetricsScores({
  filters,
  filterKey,
  timestamp,
}: Pick<MetricsQueryFilters, 'filters' | 'filterKey' | 'timestamp'>): UseQueryResult<MetricsScoresData> {
  const client = useMastraClient();
  const { interval } = bucketPlan(timestamp.start, timestamp.end);

  return useQuery({
    queryKey: ['metrics', 'scores', filterKey, interval],
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<MetricsScoresData> => {
      const recent = await client.listScores({
        filters,
        pagination: { page: 0, perPage: DISCOVERY_PAGE_SIZE },
      });
      const names = new Map(recent.scores.map(s => [s.scorerId, s.scorerName ?? s.scorerId]));
      const scorerIds = [...names.keys()].toSorted();

      const scorers = await Promise.all(
        scorerIds.map(async (scorerId): Promise<MetricsScorerData> => {
          const [aggregate, timeSeries] = await Promise.all([
            client.getScoreAggregate({ scorerId, aggregation: 'avg', filters }),
            client.getScoreTimeSeries({ scorerId, aggregation: 'avg', interval, filters }),
          ]);
          return { scorerId, name: names.get(scorerId) ?? scorerId, aggregate, timeSeries };
        }),
      );
      return { window: timestamp, interval, scorers };
    },
  });
}
