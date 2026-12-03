import type { ExperimentResultsListColumn } from './experiment-results-list-types';
import { TracesListLoadMoreError } from '@/domains/traces/components/traces-list/traces-list-load-more-error';
import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';
import { DataList, DataListSkeleton } from '@/ds/components/DataList';

export interface ExperimentResultsListSkeletonProps {
  /** The columns the list will show, so the skeleton keeps their place. */
  columns: ExperimentResultsListColumn[];
  /** Whether the rows get a leading checkbox. */
  selectable?: boolean;
  /** Announced to assistive tech, e.g. `Loading results`. */
  label?: string;
}

/** The list's place while the host loads its first page: the same columns, skeleton rows. */
export function ExperimentResultsListSkeleton({
  columns,
  selectable = false,
  label = 'Loading results',
}: ExperimentResultsListSkeletonProps) {
  const tracks = [selectable ? '2rem' : '', ...columns.map(column => column.width)].filter(Boolean).join(' ');
  return (
    <div role="status" aria-label={label} className="min-w-0">
      <DataListSkeleton columns={tracks} />
    </div>
  );
}

export interface ExperimentResultsListErrorProps {
  /** Loads the results again (e.g. the results query's `refetch`). */
  onRetry: () => void;
}

/**
 * In the list's place when the host could not load its first page, so a failed load never reads as a run without
 * results. When a later page fails, keep the loaded rows instead.
 */
export function ExperimentResultsListError({ onRetry }: ExperimentResultsListErrorProps) {
  return <TracesListLoadMoreError label="Could not load the results." onRetry={onRetry} />;
}

/** Under the header when the host has no result to list. */
export function ExperimentResultsListEmpty({ message = 'No results yet' }: { message?: string }) {
  return <DataList.NoMatch message={message} />;
}

export interface ExperimentResultsListNextPageProps {
  /** Observes the end of the list; the host loads the next page once it scrolls into view. */
  setEndOfListElement: (element: HTMLDivElement | null) => void;
}

/** The end of the list while the host has another page to load. */
export function ExperimentResultsListNextPage({ setEndOfListElement }: ExperimentResultsListNextPageProps) {
  return <DataList.NextPageLoading hasMore setEndOfListElement={setEndOfListElement} />;
}

/** Under the rows while the host loads the next page. */
export function ExperimentResultsListLoadingMore() {
  return <TracesListLoadingMore label="Loading more results" />;
}
