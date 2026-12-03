import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { ThreadRow } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useThreadsListRequest } from '../../hooks/use-threads-list-request';
import { threadToListRow } from '../../thread-list-row';
import { ThreadsExplorerContext } from './threads-explorer-context';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { TraceColumnPreferences } from '@/domains/traces/trace-list-columns';

export type ThreadsExplorerRootProps = {
  /** What the store supports. The host loads them (Studio: `useObservabilityCapabilities`) before rendering the explorer. */
  capabilities: GetObservabilityCapabilitiesResponse;
  /** The list's time range, filters and sort, kept by the host (Studio: `useObservabilityListFilters`, in the URL). */
  filters: ObservabilityListFilters;
  /** The visible columns. The host owns them (and their persistence, e.g. `useTraceColumnPreferences`). */
  columns: TraceColumnPreferences;
  onColumnsChange: (next: TraceColumnPreferences) => void;
  /** The open thread. The host keeps it (e.g. in the URL) and shows it in its own drawer. */
  selectedThreadId?: string;
  onSelectedThreadChange: (threadId: string | undefined) => void;
  /**
   * The listed threads, loaded by the host with `useThreadsListSource(useThreadsListRequest(…))` from
   * `@mastra/react/hooks/traces`.
   * `undefined` until its first page arrives: the host fills the list's place with `ThreadsExplorer.ListSkeleton`.
   */
  threads?: ThreadRow[];
  children: ReactNode;
};

/**
 * The threads page as a compound component that never fetches: the root takes the host's state, what the
 * store supports and the listed threads; each part takes its own records; every action goes back to the
 * host through a callback.
 */
export function ThreadsExplorerRoot({
  capabilities,
  filters,
  columns,
  onColumnsChange,
  selectedThreadId,
  onSelectedThreadChange,
  threads,
  children,
}: ThreadsExplorerRootProps) {
  const { sort, displayedColumns } = useThreadsListRequest({ filters, capabilities, columns });
  const rows = useMemo(() => threads?.map(threadToListRow), [threads]);

  return (
    <ThreadsExplorerContext.Provider
      value={{
        filters,
        rows,
        sort,
        displayedColumns,
        columns,
        onColumnsChange,
        selectedThreadId,
        onSelectedThreadChange,
      }}
    >
      {children}
    </ThreadsExplorerContext.Provider>
  );
}
