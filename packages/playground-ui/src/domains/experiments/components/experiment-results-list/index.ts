import { CostCell } from './cost-cell';
import { ExperimentResultsListEmpty } from './experiment-results-list-empty';
import { ExperimentResultsListError } from './experiment-results-list-error';
import { ExperimentResultsListHeader } from './experiment-results-list-header';
import { ExperimentResultsListLoadingMore } from './experiment-results-list-loading-more';
import { ExperimentResultsListNextPage } from './experiment-results-list-next-page';
import { ExperimentResultsListRoot } from './experiment-results-list-root';
import { ExperimentResultsListRows } from './experiment-results-list-rows';
import { ExperimentResultsListSkeleton } from './experiment-results-list-skeleton';
import { TokensCell } from './tokens-cell';
import { UsageCellSkeleton } from './usage-cell-skeleton';

/**
 * Experiment results (or review items) as a compound component that never fetches and takes no loading flag.
 * Each host composes its columns from the column factories, so the experiment page and the review queue each
 * list what they need.
 *
 * @example
 * if (results.isLoading) return <ExperimentResultsList.Skeleton columns={[itemIdColumn(), inputColumn()]} selectable />;
 * if (!results.data) return <ExperimentResultsList.Error onRetry={() => void results.refetch()} />;
 *
 * const columns = [itemIdColumn(), inputColumn(), ...outputAndErrorColumns(results.data), ...scorerColumns(scores)];
 * <ExperimentResultsList results={results.data} columns={columns} selection={selection}>
 *   <ExperimentResultsList.Header />
 *   {results.data.length === 0 ? <ExperimentResultsList.Empty /> : (
 *     <ExperimentResultsList.Rows onResultClick={open} featuredResultId={openId} />
 *   )}
 *   {results.isFetchingNextPage && <ExperimentResultsList.LoadingMore />}
 * </ExperimentResultsList>
 */
export const ExperimentResultsList = Object.assign(ExperimentResultsListRoot, {
  Header: ExperimentResultsListHeader,
  Rows: ExperimentResultsListRows,
  Empty: ExperimentResultsListEmpty,
  Error: ExperimentResultsListError,
  Skeleton: ExperimentResultsListSkeleton,
  NextPage: ExperimentResultsListNextPage,
  LoadingMore: ExperimentResultsListLoadingMore,
  CostCell,
  TokensCell,
  UsageCellSkeleton,
});

export {
  costColumn,
  durationColumn,
  errorColumn,
  inputColumn,
  itemIdColumn,
  outputAndErrorColumns,
  outputColumn,
  scorerColumns,
  scoresColumn,
  statusColumn,
  tagsColumn,
  tokensColumn,
} from './experiment-results-list-columns';
export type { CostCellProps } from './cost-cell';
export type { TokensCellProps } from './tokens-cell';
export { useExperimentResultsList } from './experiment-results-list-context';
export type { ExperimentResultsListContextValue } from './experiment-results-list-context';
export type { ExperimentResultsListProps } from './experiment-results-list-root';
export type { ExperimentResultsListRowsProps } from './experiment-results-list-rows';
export type { ExperimentResultsListErrorProps } from './experiment-results-list-error';
export type { ExperimentResultsListNextPageProps } from './experiment-results-list-next-page';
export type { ExperimentResultsListSkeletonProps } from './experiment-results-list-skeleton';
export type {
  ExperimentResultsListColumn,
  ExperimentResultsListItem,
  ExperimentResultsListSelection,
} from './experiment-results-list-types';
