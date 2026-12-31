import { DatasetsListExperimentsSummary } from './datasets-list-experiments-summary';
import { DatasetsListExperimentsSummaryError } from './datasets-list-experiments-summary-error';
import { DatasetsListExperimentsSummarySkeleton } from './datasets-list-experiments-summary-skeleton';
import { DatasetsListHeader } from './datasets-list-header';
import { DatasetsListLoadingMore } from './datasets-list-loading-more';
import { DatasetsListNextPage } from './datasets-list-next-page';
import { DatasetsListNoMatch } from './datasets-list-no-match';
import { DatasetsListRoot } from './datasets-list-root';
import { DatasetsListRows } from './datasets-list-rows';
import { DatasetsListSkeleton } from './datasets-list-skeleton';

/**
 * The datasets list as a compound component that never fetches and takes no loading flag. The host loads the
 * datasets (`useInfiniteDatasets`) and the experiments (`useExperiments`), narrows the datasets with
 * `filterDatasets` / `filterByExperiments`, and picks each part's state.
 *
 * @example
 * if (datasets.isLoading) return <DatasetsList.Skeleton />;
 *
 * <DatasetsList datasets={shown} sort={sort} onSortChange={onSortChange}>
 *   <DatasetsList.Header />
 *   <DatasetsList.Rows summary={dataset => <ExperimentsCell dataset={dataset} />} />
 *   {shown.length === 0 && !datasets.hasNextPage && <DatasetsList.NoMatch />}
 *   {datasets.isFetchingNextPage ? <DatasetsList.LoadingMore /> : datasets.hasNextPage && (
 *     <DatasetsList.NextPage setEndOfListElement={datasets.setEndOfListElement} />
 *   )}
 * </DatasetsList>
 */
export const DatasetsList = Object.assign(DatasetsListRoot, {
  Header: DatasetsListHeader,
  Rows: DatasetsListRows,
  ExperimentsSummary: DatasetsListExperimentsSummary,
  ExperimentsSummarySkeleton: DatasetsListExperimentsSummarySkeleton,
  ExperimentsSummaryError: DatasetsListExperimentsSummaryError,
  NoMatch: DatasetsListNoMatch,
  NextPage: DatasetsListNextPage,
  LoadingMore: DatasetsListLoadingMore,
  Skeleton: DatasetsListSkeleton,
});

export { useDatasetsList } from './datasets-list-context';
export type { DatasetsListContextValue, DatasetsSortKey } from './datasets-list-context';
export type { DatasetsListProps } from './datasets-list-root';
export type { DatasetsListRowsProps } from './datasets-list-rows';
export type { DatasetsListExperimentsSummaryProps } from './datasets-list-experiments-summary';
export type { DatasetsListNextPageProps } from './datasets-list-next-page';
