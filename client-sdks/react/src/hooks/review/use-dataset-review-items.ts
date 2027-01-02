import type { DatasetExperiment, DatasetExperimentResult, MastraClient } from '@mastra/client-js';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  InfiniteData,
  QueryClient,
  QueryKey,
  UseInfiniteQueryResult,
  UseQueryResult,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import { experimentScoresQueryOptions } from '../datasets/use-dataset-experiments';
import { useExperimentsForDatasetFilter } from '../experiments';
import type { ExperimentTargetFilter } from '../experiments';
import type { MastraInfiniteQueryOptions, MastraQueryOptions } from '../shared/query-options';
import { useInView } from '../shared/use-in-view';
import type { ReviewItem } from './types';

type ReviewStatus = 'needs-review' | 'complete';

type Scores = Record<string, number>;

/** An experiment's scores per dataset item, and per item and trace for items run more than once. */
interface ExperimentScores {
  latestByItemId: Record<string, Scores>;
  /** Newest scores per item among rows that name no trace, the only fallback for a traced attempt. */
  untracedByItemId: Record<string, Scores>;
  byItemAndTrace: Record<string, Scores>;
}

const NO_SCORES: ExperimentScores = { latestByItemId: {}, untracedByItemId: {}, byItemAndTrace: {} };

const traceKey = (itemId: string, traceId: string) => `${itemId}\u0000${traceId}`;

type ScoreRow = { scorerId: string; score: number; createdAt: string; traceId?: string | null };

/** The newest score of each scorer, whatever order the store returns them in. */
const newestByScorer = (rows: ScoreRow[]): Scores => {
  const latestByScorer = new Map<string, ScoreRow>();
  for (const row of rows) {
    const latest = latestByScorer.get(row.scorerId);
    if (!latest || Date.parse(row.createdAt) > Date.parse(latest.createdAt)) latestByScorer.set(row.scorerId, row);
  }
  return Object.fromEntries([...latestByScorer].map(([scorerId, row]) => [scorerId, row.score]));
};

/** The scores of an experiment as `{ [scorerId]: score }` per dataset item id, and per item and trace. */
const loadExperimentScores = async (
  queryClient: QueryClient,
  client: MastraClient,
  experimentId: string,
): Promise<ExperimentScores> => {
  // Like on the experiment page, scores that fail to load leave the results visible.
  const rowsByItemId = await queryClient
    .fetchQuery(experimentScoresQueryOptions(client, experimentId, undefined))
    .catch(() => undefined);
  if (!rowsByItemId) return NO_SCORES;

  // Repeated trials store one score per attempt, each on the attempt's trace.
  const scores: ExperimentScores = { latestByItemId: {}, untracedByItemId: {}, byItemAndTrace: {} };
  for (const [itemId, rows] of Object.entries(rowsByItemId)) {
    scores.latestByItemId[itemId] = newestByScorer(rows);
    scores.untracedByItemId[itemId] = newestByScorer(rows.filter(row => !row.traceId));
    const rowsByTrace = new Map<string, ScoreRow[]>();
    for (const row of rows) {
      if (!row.traceId) continue;
      const traceRows = rowsByTrace.get(row.traceId) ?? [];
      traceRows.push(row);
      rowsByTrace.set(row.traceId, traceRows);
    }
    for (const [traceId, traceRows] of rowsByTrace) {
      scores.byItemAndTrace[traceKey(itemId, traceId)] = newestByScorer(traceRows);
    }
  }
  return scores;
};

/**
 * The scores of the attempt that produced `result`. A traced attempt with no
 * scores on its own trace falls back only to scores that name no trace, never
 * to another attempt's; an untraced result shows the item's newest scores.
 */
const scoresOf = (result: DatasetExperimentResult, scores: ExperimentScores): Scores => {
  if (!result.traceId) return scores.latestByItemId[result.itemId] ?? {};
  return scores.byItemAndTrace[traceKey(result.itemId, result.traceId)] ?? scores.untracedByItemId[result.itemId] ?? {};
};

const toReviewItem = (
  result: DatasetExperimentResult,
  datasetId: string | undefined,
  scores: ExperimentScores,
): ReviewItem => ({
  id: result.id,
  input: result.input,
  output: result.output,
  error: result.error,
  itemId: result.itemId,
  experimentId: result.experimentId,
  datasetId,
  traceId: result.traceId ?? undefined,
  scores: scoresOf(result, scores),
  tags: result.tags ?? [],
  targetType: result.targetType,
  createdAt: result.createdAt,
  startedAt: result.startedAt,
  completedAt: result.completedAt,
  status: result.status,
  groundTruth: result.groundTruth,
  toolMockReport: result.toolMockReport,
});

export interface ReviewItemsOptions extends ExperimentTargetFilter {
  /** When set, only this experiment's results are loaded; otherwise every experiment in the project. */
  experimentId?: string;
  /** Explicit source owned by the caller; an empty list disables discovery too. */
  experiments?: DatasetExperiment[];
  isLoadingExperiments?: boolean;
  /** TanStack overrides spread last into the review-items query. */
  queryOptions?: MastraQueryOptions<ReviewItem[]>;
}

/**
 * Loads experiment results with the given review status, across the project, scoped to a target,
 * or scoped to one experiment.
 */
const useReviewItemsByStatus = (
  status: ReviewStatus,
  {
    experimentId,
    targetType,
    targetId,
    experiments: suppliedExperiments,
    isLoadingExperiments = false,
    queryOptions,
  }: ReviewItemsOptions,
): UseQueryResult<ReviewItem[], Error> => {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  const hasSuppliedExperiments = suppliedExperiments !== undefined;
  const { data: experimentsData, isLoading: isDiscoveringExperiments } = useExperimentsForDatasetFilter({
    datasetId: undefined,
    target: { targetType, targetId },
    queryOptions: { enabled: !hasSuppliedExperiments },
  });
  const experiments = hasSuppliedExperiments ? suppliedExperiments : experimentsData?.experiments;
  const isLoadingSource = hasSuppliedExperiments ? isLoadingExperiments : isDiscoveringExperiments;
  const scopedExperiments = experimentId ? experiments?.filter(exp => exp.id === experimentId) : experiments;

  const query = useQuery({
    queryKey: [
      'review-items',
      status,
      experimentId ?? 'all',
      hasSuppliedExperiments ? 'supplied' : 'discovered',
      hasSuppliedExperiments ? undefined : targetType || 'all',
      hasSuppliedExperiments ? undefined : targetId || 'all',
      scopedExperiments?.map(e => [e.datasetId, e.id]),
    ],
    queryFn: async () => {
      if (!scopedExperiments || scopedExperiments.length === 0) return [] as ReviewItem[];

      const allResults = await Promise.all(
        scopedExperiments.map(async exp => {
          if (!exp.datasetId) return [];
          try {
            const { results } = await client.listDatasetExperimentResults(exp.datasetId, exp.id);
            const flagged = results.filter(r => r.status === status);
            if (flagged.length === 0) return [];
            const scores = await loadExperimentScores(queryClient, client, exp.id);
            return flagged.map(r => toReviewItem(r, exp.datasetId ?? undefined, scores));
          } catch {
            return [];
          }
        }),
      );

      return allResults.flat() as ReviewItem[];
    },
    enabled: Boolean(experiments),
    refetchOnWindowFocus: false,
    ...queryOptions,
  });

  // The results query is disabled until experiments arrive, so its own `isLoading`
  // is false during that window; surface the upstream load to avoid an empty flash.
  return { ...query, isLoading: query.isLoading || isLoadingSource } as UseQueryResult<ReviewItem[], Error>;
};

/** Loads persisted review items (status='needs-review'), project-wide, per target or for one experiment. */
export const useReviewItems = (options: ReviewItemsOptions = {}) => useReviewItemsByStatus('needs-review', options);

/** Loads completed review items (status='complete'), project-wide, per target or for one experiment. */
export const useCompletedItems = (options: ReviewItemsOptions = {}) => useReviewItemsByStatus('complete', options);

const RESULTS_PER_PAGE = 100;

/** The next results page to load, for each experiment that still has matching results. */
export interface ReviewItemsCursor {
  page: number;
  experiments: Array<{ experimentId: string; datasetId: string }>;
}

export interface ReviewItemsPage {
  items: ReviewItem[];
  next?: ReviewItemsCursor;
}

export interface InfiniteReviewItemsOptions extends Omit<ReviewItemsOptions, 'queryOptions'> {
  /** TanStack overrides spread last into the review-items infinite query. */
  queryOptions?: MastraInfiniteQueryOptions<ReviewItemsPage, ReviewItem[], QueryKey, ReviewItemsCursor>;
}

const loadReviewItemsPage = async (
  queryClient: QueryClient,
  client: MastraClient,
  status: ReviewStatus,
  { page, experiments }: ReviewItemsCursor,
): Promise<ReviewItemsPage> => {
  const pages = await Promise.all(
    experiments.map(async experiment => {
      try {
        const { results, pagination } = await client.listDatasetExperimentResults(
          experiment.datasetId,
          experiment.experimentId,
          { page, perPage: RESULTS_PER_PAGE, status },
        );
        // Only experiments with results in this queue need their scores
        const scores = results.some(r => r.status === status)
          ? await loadExperimentScores(queryClient, client, experiment.experimentId)
          : NO_SCORES;
        return { experiment, results, scores, hasMore: pagination.hasMore && results.length > 0 };
      } catch {
        return { experiment, results: [], scores: NO_SCORES, hasMore: false };
      }
    }),
  );
  const withMore = pages.filter(p => p.hasMore).map(p => p.experiment);

  return {
    // Servers without the `status` filter return every result.
    items: pages.flatMap(({ experiment, results, scores }) =>
      results.filter(r => r.status === status).map(r => toReviewItem(r, experiment.datasetId, scores)),
    ),
    next: withMore.length > 0 ? { page: page + 1, experiments: withMore } : undefined,
  };
};

/**
 * Infinite-scroll review items with the given status. Each page holds the next results page of every
 * scoped experiment that still has matching results.
 */
const useInfiniteReviewItemsByStatus = (
  status: ReviewStatus,
  {
    experimentId,
    targetType,
    targetId,
    experiments: suppliedExperiments,
    isLoadingExperiments = false,
    queryOptions,
  }: InfiniteReviewItemsOptions,
): UseInfiniteQueryResult<ReviewItem[], Error> & {
  setEndOfListElement: (element: HTMLDivElement | null) => void;
} => {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  const { inView: isEndOfListInView, setRef: setEndOfListElement } = useInView();
  const hasSuppliedExperiments = suppliedExperiments !== undefined;
  const { data: experimentsData, isLoading: isDiscoveringExperiments } = useExperimentsForDatasetFilter({
    datasetId: undefined,
    target: { targetType, targetId },
    queryOptions: { enabled: !hasSuppliedExperiments },
  });
  const experiments = hasSuppliedExperiments ? suppliedExperiments : experimentsData?.experiments;
  const isLoadingSource = hasSuppliedExperiments ? isLoadingExperiments : isDiscoveringExperiments;
  const scopedExperiments = experimentId ? experiments?.filter(exp => exp.id === experimentId) : experiments;

  const query = useInfiniteQuery({
    queryKey: [
      'review-items',
      status,
      'infinite',
      experimentId ?? 'all',
      hasSuppliedExperiments ? 'supplied' : 'discovered',
      hasSuppliedExperiments ? undefined : targetType || 'all',
      hasSuppliedExperiments ? undefined : targetId || 'all',
      scopedExperiments?.map(e => [e.datasetId, e.id]),
    ],
    queryFn: async ({ pageParam }) => {
      let page = await loadReviewItemsPage(queryClient, client, status, pageParam);
      // An empty page would hide the end-of-list sentinel, so keep reading until something matches.
      while (page.items.length === 0 && page.next) {
        page = await loadReviewItemsPage(queryClient, client, status, page.next);
      }
      return page;
    },
    initialPageParam: {
      page: 0,
      experiments: (scopedExperiments ?? []).flatMap(exp =>
        exp.datasetId ? [{ experimentId: exp.id, datasetId: exp.datasetId }] : [],
      ),
    },
    getNextPageParam: lastPage => lastPage.next,
    select: (data: InfiniteData<ReviewItemsPage, ReviewItemsCursor>) => data.pages.flatMap(page => page.items),
    enabled: Boolean(experiments),
    refetchOnWindowFocus: false,
    ...queryOptions,
  });

  // Waits for refetches too: `fetchNextPage` would cancel the refresh that follows a status change.
  useEffect(() => {
    if (isEndOfListInView && query.hasNextPage && !query.isFetching) {
      void query.fetchNextPage({ cancelRefetch: false });
    }
  }, [isEndOfListInView, query]);

  return { ...query, isLoading: query.isLoading || isLoadingSource, setEndOfListElement } as UseInfiniteQueryResult<
    ReviewItem[],
    Error
  > & { setEndOfListElement: (element: HTMLDivElement | null) => void };
};

/** Infinite-scroll review items (status='needs-review'), project-wide, per target or for one experiment. */
export const useInfiniteReviewItems = (options: InfiniteReviewItemsOptions = {}) =>
  useInfiniteReviewItemsByStatus('needs-review', options);

/** Infinite-scroll completed review items (status='complete'), project-wide, per target or for one experiment. */
export const useInfiniteCompletedItems = (options: InfiniteReviewItemsOptions = {}) =>
  useInfiniteReviewItemsByStatus('complete', options);
