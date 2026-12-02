import {
  ExperimentResultsListLoadingMore,
  ExperimentResultsListNextPage,
  ExperimentResultsListSkeleton,
} from './experiment-results-list-parts';
import { ExperimentResultsList as ExperimentResultsListRoot } from './experiment-results-list-root';
import { ExperimentResultsListUsage, ExperimentResultsListUsageSkeleton } from './experiment-results-list-usage';

/**
 * A list of experiment results (or review items) the host loaded. It never fetches and takes no loading flag:
 * the host shows `ExperimentResultsList.Skeleton` until the first page arrives, then the list with its paging
 * footer as children.
 */
export const ExperimentResultsList = Object.assign(ExperimentResultsListRoot, {
  Skeleton: ExperimentResultsListSkeleton,
  NextPage: ExperimentResultsListNextPage,
  LoadingMore: ExperimentResultsListLoadingMore,
  Usage: ExperimentResultsListUsage,
  UsageSkeleton: ExperimentResultsListUsageSkeleton,
});

export type {
  ExperimentResultsListColumn,
  ExperimentResultsListItem,
  ExperimentResultsListProps,
} from './experiment-results-list-root';
export type {
  ExperimentResultsListNextPageProps,
  ExperimentResultsListSkeletonProps,
} from './experiment-results-list-parts';
export type { ExperimentResultsListUsageProps } from './experiment-results-list-usage';
