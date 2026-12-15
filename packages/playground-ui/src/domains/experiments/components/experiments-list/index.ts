import { ExperimentReviewCell } from '../experiment-review-cell';
import { ExperimentReviewCellError } from '../experiment-review-cell-error';
import { ExperimentReviewCellSkeleton } from '../experiment-review-cell-skeleton';
import { ExperimentUsageCells } from '../experiment-usage-cells';
import { ExperimentUsageCellsError } from '../experiment-usage-cells-error';
import { ExperimentUsageCellsSkeleton } from '../experiment-usage-cells-skeleton';
import { ExperimentsListHeader } from './experiments-list-header';
import { ExperimentsListLoadingMore } from './experiments-list-loading-more';
import { ExperimentsListNextPage } from './experiments-list-next-page';
import { ExperimentsListNoMatch } from './experiments-list-no-match';
import { ExperimentsListRoot } from './experiments-list-root';
import { ExperimentsListRows } from './experiments-list-rows';
import { ExperimentsListSkeleton } from './experiments-list-skeleton';

/**
 * The experiments list as a compound component that never fetches and takes no loading flag. The host loads the
 * experiments, their datasets, metrics and review summary, narrows the experiments with `filterExperiments`, and
 * picks each part's state.
 *
 * @example
 * if (experiments.isLoading) return <ExperimentsList.Skeleton showUsage={supportsMetrics} />;
 *
 * <ExperimentsList experiments={shown} showUsage={supportsMetrics} selection={selection}>
 *   <ExperimentsList.Header />
 *   <ExperimentsList.Rows
 *     datasetNames={datasetNames}
 *     usage={experiment => metrics.isLoading ? <ExperimentsList.UsageSkeleton experiment={experiment} /> : (
 *       <ExperimentsList.Usage metrics={metrics.data?.get(experiment.id)} />
 *     )}
 *   />
 *   {shown.length === 0 && !hasNextPage && <ExperimentsList.NoMatch />}
 *   {isFetchingNextPage ? <ExperimentsList.LoadingMore /> : hasNextPage && (
 *     <ExperimentsList.NextPage setEndOfListElement={setEndOfListElement} />
 *   )}
 * </ExperimentsList>
 */
export const ExperimentsList = Object.assign(ExperimentsListRoot, {
  Header: ExperimentsListHeader,
  Rows: ExperimentsListRows,
  Usage: ExperimentUsageCells,
  UsageSkeleton: ExperimentUsageCellsSkeleton,
  UsageError: ExperimentUsageCellsError,
  Review: ExperimentReviewCell,
  ReviewSkeleton: ExperimentReviewCellSkeleton,
  ReviewError: ExperimentReviewCellError,
  NoMatch: ExperimentsListNoMatch,
  NextPage: ExperimentsListNextPage,
  LoadingMore: ExperimentsListLoadingMore,
  Skeleton: ExperimentsListSkeleton,
});

export { useExperimentsList } from './experiments-list-context';
export type {
  ExperimentsListContextValue,
  ExperimentsListSelection,
  ExperimentsSortKey,
} from './experiments-list-context';
export type { ExperimentsListProps } from './experiments-list-root';
export type { ExperimentsListRowsProps } from './experiments-list-rows';
export type { ExperimentsListNextPageProps } from './experiments-list-next-page';
export type { ExperimentsListSkeletonProps } from './experiments-list-skeleton';
export { datasetLabel, filterExperiments, newestFirst } from './helpers';
export type { ExperimentsListFilters } from './helpers';
