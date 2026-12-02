import { createContext, useContext } from 'react';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { TracesListViewTrace } from '@/domains/traces/components/traces-list-view';
import type { TraceColumnPreferences } from '@/domains/traces/trace-list-columns';

/** The list's id, shared by the list and its skeleton so both keep the same column widths. */
export const THREADS_LIST_ID = 'all-threads';

export type ThreadsExplorerContextValue = {
  filters: ObservabilityListFilters;
  /** The listed threads as list rows; `undefined` until the host has its first page. */
  rows?: TracesListViewTrace[];
  columns: TraceColumnPreferences;
  onColumnsChange: (next: TraceColumnPreferences) => void;
  /** The selected columns the store can fill; the others stay saved for a store that can. */
  displayedColumns: TraceColumnPreferences;
  selectedThreadId?: string;
  onSelectedThreadChange: (threadId: string | undefined) => void;
};

export const ThreadsExplorerContext = createContext<ThreadsExplorerContextValue | undefined>(undefined);

export function useThreadsExplorer(): ThreadsExplorerContextValue {
  const context = useContext(ThreadsExplorerContext);
  if (!context) throw new Error('ThreadsExplorer parts must be rendered inside <ThreadsExplorer>.');
  return context;
}
