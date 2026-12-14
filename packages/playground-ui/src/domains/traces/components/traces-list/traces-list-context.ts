import type { Virtualizer } from '@tanstack/react-virtual';
import { createContext, useContext } from 'react';
import type { RefObject } from 'react';
import type { TracesListColumn } from './traces-list-column';
import type { TracesListViewTrace } from './traces-list-types';
import type { useDataListKeyboard } from '@/ds/components/DataList';

export type TracesListContextValue = {
  rows: TracesListViewTrace[];
  columns: TracesListColumn[];
  /** The list's scroll area, which the rows virtualize against. */
  scrollRef: RefObject<HTMLDivElement | null>;
  /**
   * The rows' window over the scroll area. The root owns it, so it measures once the list has attached its
   * scroll area, and re-renders the rows through this context as the reader scrolls.
   */
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  /** Arrow-key navigation props for the row at an index. */
  getRowProps: ReturnType<typeof useDataListKeyboard>['getRowProps'];
};

export const TracesListContext = createContext<TracesListContextValue | undefined>(undefined);

/** The enclosing `TracesList`'s rows and columns. */
export function useTracesListContext(): TracesListContextValue {
  const value = useContext(TracesListContext);
  if (!value) throw new Error('TracesList parts must be rendered inside a TracesList');
  return value;
}
