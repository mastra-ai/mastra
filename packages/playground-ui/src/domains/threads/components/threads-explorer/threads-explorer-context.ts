import { createContext, useContext } from 'react';
import type { ThreadsListRequest } from '../../hooks/use-threads-list-request';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { TracesListViewTrace } from '@/domains/traces/components/traces-list/traces-list-types';
import type { TraceColumnPreferences } from '@/domains/traces/trace-list-columns';

export type ThreadsExplorerContextValue = Pick<ThreadsListRequest, 'sort' | 'displayedColumns'> & {
  filters: ObservabilityListFilters;
  /** The listed threads as list rows; `undefined` until the host has its first page. */
  rows?: TracesListViewTrace[];
  columns: TraceColumnPreferences;
  onColumnsChange: (next: TraceColumnPreferences) => void;
  selectedThreadId?: string;
  onSelectedThreadChange: (threadId: string | undefined) => void;
};

export const ThreadsExplorerContext = createContext<ThreadsExplorerContextValue | undefined>(undefined);

export function useThreadsExplorer(): ThreadsExplorerContextValue {
  const context = useContext(ThreadsExplorerContext);
  if (!context) throw new Error('ThreadsExplorer parts must be rendered inside <ThreadsExplorer>.');
  return context;
}
