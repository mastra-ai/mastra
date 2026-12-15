import type { ReactNode } from 'react';
import { traceListColumns } from '../traces-list/trace-list-column-sets';
import { TracesListLoadMore } from '../traces-list/traces-list-load-more';
import type { TracesListLoadMoreProps } from '../traces-list/traces-list-load-more';
import { TracesListLoadMoreError } from '../traces-list/traces-list-load-more-error';
import { TracesListLoadingMore } from '../traces-list/traces-list-loading-more';
import { TracesListSkeleton } from '../traces-list/traces-list-skeleton';
import { TracesPageSkeleton } from '../traces-page-skeleton';
import { useTraceUsageColumns, useTracesConfig } from './traces-explorer-context';
import { TracesExplorerListHeader } from './traces-explorer-list-header';
import {
  ObservabilityHistogramError,
  ObservabilityHistogramSkeleton,
} from '@/domains/observability/components/observability-histogram';
import { LoadErrorState } from '@/ds/components/LoadErrorState';

/*
 * What the host renders in a part's place while it loads that part's records, or when they failed. The
 * parts themselves never take a loading or error flag.
 */

/** The whole body (toolbar and list) while the host loads what it needs to draw it, e.g. the filter fields. */
export function TracesExplorerSkeleton() {
  const { displayedPreferences } = useTraceUsageColumns();
  return (
    <>
      <h1 className="sr-only">Traces</h1>
      <TracesPageSkeleton columnPreferences={displayedPreferences} />
    </>
  );
}

/** The list's place while the host loads its first page: the same columns, skeleton rows. */
export function TracesExplorerListSkeleton() {
  const { listId } = useTracesConfig();
  const { displayedPreferences } = useTraceUsageColumns();
  return (
    <TracesListSkeleton
      listId={listId}
      columns={traceListColumns(displayedPreferences)}
      label="Loading traces"
      // The headers sort as soon as they show, as they will once the rows land.
      header={<TracesExplorerListHeader />}
    />
  );
}

export interface TracesExplorerListErrorProps {
  /** The error the host's list request failed with. */
  error: unknown;
  /** Asks for the list again (e.g. the list query's `refetch`); offers Retry when retrying can help. */
  onRetry?: () => void;
  /** The retry is in flight. */
  retrying?: boolean;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The list failed to load: pass it as `TracesExplorer.Body`'s `fallback`. Session and access errors read as such. */
export function TracesExplorerListError({ error, onRetry, retrying, sessionExpired }: TracesExplorerListErrorProps) {
  return (
    <LoadErrorState
      title="Failed to load traces"
      error={error}
      resource="traces"
      art="traces"
      onRetry={onRetry}
      retrying={retrying}
      sessionExpired={sessionExpired}
    />
  );
}

/** The end of the list while the host has another page: asks for it once scrolled into view. */
export function TracesExplorerLoadMore(props: TracesListLoadMoreProps) {
  return <TracesListLoadMore {...props} />;
}

/** Under the rows when the next page failed: the loaded traces stay, and "Try again" asks for the page again. */
export function TracesExplorerLoadMoreError({ onRetry }: { onRetry: () => void }) {
  return <TracesListLoadMoreError label="Could not load more traces." onRetry={onRetry} />;
}

/** Under the rows while the host loads the next page. */
export function TracesExplorerLoadingMore() {
  return <TracesListLoadingMore label="Loading more traces" />;
}

/** The histogram strip while the host loads the counts. */
export function TracesExplorerHistogramSkeleton() {
  return <ObservabilityHistogramSkeleton label="Traces over time" />;
}

/** The histogram strip when the counts failed to load. */
export function TracesExplorerHistogramError() {
  return <ObservabilityHistogramError label="Traces over time" />;
}
