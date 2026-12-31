import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { TraceUsageSummary } from '../../trace-list-columns';
import type { TracesListErrorRow } from './traces-list-types';

export type TracesListRowsContextValue = {
  usage?: ReadonlyMap<string, TraceUsageSummary>;
  errorDetails?: (row: TracesListErrorRow) => ReactNode;
};

export const TracesListRowsContext = createContext<TracesListRowsContextValue>({});

/** The enclosing `TracesList.Rows`' usage totals and error details, for the cells that draw them. */
export function useTracesListRows() {
  return useContext(TracesListRowsContext);
}
