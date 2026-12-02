import { createContext, useContext } from 'react';
import type { TraceColumnPreferences } from '../../../traces/trace-list-columns';
import type { SpansListRequest, SpansSupport } from '../../hooks/use-spans-list-request';
import type { SpanSelection } from '../../span-selection';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type {
  TracesListSortField,
  TracesListViewTrace,
} from '@/domains/traces/components/traces-list/traces-list-types';

export type SpansExplorerContextValue = Pick<SpansListRequest, 'sort' | 'sortableFields' | 'displayedColumns'> & {
  support: SpansSupport;
  filters: ObservabilityListFilters<TracesListSortField>;
  /** The listed spans as list rows; `undefined` until the host has its first page. */
  rows?: TracesListViewTrace[];
  columns: TraceColumnPreferences;
  onColumnsChange: (next: TraceColumnPreferences) => void;
  selection?: SpanSelection;
  onSelectionChange: (selection: SpanSelection | undefined) => void;
};

export const SpansExplorerContext = createContext<SpansExplorerContextValue | undefined>(undefined);

export function useSpansExplorer(): SpansExplorerContextValue {
  const context = useContext(SpansExplorerContext);
  if (!context) throw new Error('SpansExplorer parts must be rendered inside <SpansExplorer>.');
  return context;
}
