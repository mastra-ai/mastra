import { createContext, useContext } from 'react';
import type { TraceCustomColumn } from '../../trace-list-columns';
import type { TracesListSort, TracesListSortField } from './traces-list-types';

export type TracesListHeaderContextValue = {
  sort?: TracesListSort;
  sortableFields: readonly TracesListSortField[];
  onSortChange?: (sort: TracesListSort) => void;
  onFilterByField?: (field: TraceCustomColumn, value: string) => void;
};

export const TracesListHeaderContext = createContext<TracesListHeaderContextValue>({ sortableFields: [] });

/** The enclosing `TracesList.Header`'s sort and column filters, for the header cells. */
export function useTracesListHeader() {
  return useContext(TracesListHeaderContext);
}
