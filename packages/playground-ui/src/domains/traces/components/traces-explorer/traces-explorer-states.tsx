import { TracesErrorContent } from '../traces-error-content';
import { TracesListLoadMore, TracesListLoadingMore, TracesListViewSkeleton } from '../traces-list-view';
import type { TracesListLoadMoreProps } from '../traces-list-view';
import { TracesPageSkeleton } from '../traces-page-skeleton';
import { useTraceUsageColumns, useTracesConfig } from './traces-explorer-context';
import {
  ObservabilityHistogramError,
  ObservabilityHistogramSkeleton,
} from '@/domains/observability/components/observability-histogram';
import { Button } from '@/ds/components/Button';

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
  return <TracesListViewSkeleton listId={listId} columnPreferences={displayedPreferences} />;
}

export interface TracesExplorerListErrorProps {
  /** The error the host's list request failed with. */
  error: unknown;
  /** Asks for the list again (e.g. the list query's `refetch`); offers a "Try again" button when given. */
  onRetry?: () => void;
}

/** The list failed to load: pass it as `TracesExplorer.Body`'s `fallback`. Session and access errors read as such. */
export function TracesExplorerListError({ error, onRetry }: TracesExplorerListErrorProps) {
  const retry = onRetry && (
    <Button type="button" variant="default" onClick={onRetry}>
      Try again
    </Button>
  );
  return <TracesErrorContent error={error} resource="traces" errorTitle="Failed to load traces" actionSlot={retry} />;
}

/** The end of the list while the host has another page: asks for it once scrolled into view. */
export function TracesExplorerLoadMore(props: TracesListLoadMoreProps) {
  return <TracesListLoadMore {...props} />;
}

/** Under the rows while the host loads the next page. */
export function TracesExplorerLoadingMore() {
  return <TracesListLoadingMore />;
}

/** The histogram strip while the host loads the counts. */
export function TracesExplorerHistogramSkeleton() {
  return <ObservabilityHistogramSkeleton label="Traces over time" />;
}

/** The histogram strip when the counts failed to load. */
export function TracesExplorerHistogramError() {
  return <ObservabilityHistogramError label="Traces over time" />;
}
