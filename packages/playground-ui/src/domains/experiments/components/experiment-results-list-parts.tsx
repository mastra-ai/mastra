import { TracesListLoadingMore } from '@/domains/traces/components/traces-list/traces-list-loading-more';
import { DataList, DataListSkeleton } from '@/ds/components/DataList';

export interface ExperimentResultsListSkeletonProps {
  /** The sizes of the columns the list will show, so the skeleton keeps their place. */
  columnSizes: string[];
  /** Whether the rows get a leading checkbox. */
  selectable?: boolean;
  /** Announced to assistive tech, e.g. `Loading results`. */
  label?: string;
}

/** The list's place while the host loads its first page: the same columns, skeleton rows. */
export function ExperimentResultsListSkeleton({
  columnSizes,
  selectable = false,
  label = 'Loading results',
}: ExperimentResultsListSkeletonProps) {
  const columns = [selectable ? '2rem' : '', ...columnSizes].filter(Boolean).join(' ');
  return (
    <div role="status" aria-label={label} className="min-w-0">
      <DataListSkeleton columns={columns} />
    </div>
  );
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
