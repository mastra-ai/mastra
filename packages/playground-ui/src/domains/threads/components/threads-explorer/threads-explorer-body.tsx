import type { ReactNode } from 'react';
import { useThreadsExplorer } from './threads-explorer-context';
import { ObservabilityListBody } from '@/domains/observability/components/observability-list-body';
import { NoTracesInfo } from '@/domains/traces/components/no-traces-info';

export type ThreadsExplorerBodyProps = {
  /** Controls above the list (saved views, filters, columns…). */
  toolbar?: ReactNode;
  /** Stands in for the list, e.g. `<ThreadsExplorer.ListError />` when the list failed. */
  fallback?: ReactNode;
  /** The list's place: `ThreadsExplorer.ListSkeleton` while the host loads the first page, then `ThreadsExplorer.List`. */
  children: ReactNode;
};

/** The threads page body. Once the host has threads and none match, it shows the empty state in the list's place. */
export function ThreadsExplorerBody({ toolbar, fallback, children }: ThreadsExplorerBodyProps) {
  const { rows, filters, selectedThreadId } = useThreadsExplorer();
  // Same rule as /traces: an empty window without filters gets the full-page empty state.
  const isEmpty = rows?.length === 0 && !filters.contentFiltersApplied && !selectedThreadId;
  const empty = isEmpty ? (
    <NoTracesInfo
      resource="threads"
      datePreset={filters.datePreset}
      dateFrom={filters.dateFrom}
      dateTo={filters.dateTo}
    />
  ) : undefined;

  return (
    <>
      <h1 className="sr-only">Threads</h1>
      <ObservabilityListBody toolbar={toolbar} fallback={fallback || empty}>
        {children}
      </ObservabilityListBody>
    </>
  );
}
