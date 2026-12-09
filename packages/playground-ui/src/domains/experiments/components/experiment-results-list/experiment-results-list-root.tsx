'use client';

import type { ReactNode } from 'react';
import { ExperimentResultsListContext } from './experiment-results-list-context';
import type {
  ExperimentResultsListColumn,
  ExperimentResultsListItem,
  ExperimentResultsListSelection,
} from './experiment-results-list-types';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';

export interface ExperimentResultsListProps {
  /** The results to list, in order. */
  results: ExperimentResultsListItem[];
  /** The columns the host composes from the column factories (`itemIdColumn()`, `inputColumn()`, …), in order. */
  columns: ExperimentResultsListColumn[];
  /** Adds a checkbox to each row. */
  selection?: ExperimentResultsListSelection;
  /** `ExperimentResultsList.Header`, `.Rows` (or `.Empty`), then the paging footer the host picks. */
  children: ReactNode;
}

/** The results the host loaded, as a list of the columns it composes. It never fetches. */
export function ExperimentResultsListRoot({ results, columns, selection, children }: ExperimentResultsListProps) {
  const { containerRef, getRowProps } = useDataListKeyboard({ count: results.length });
  const tracks = [selection ? '2rem' : '', ...columns.map(column => column.width)].filter(Boolean).join(' ');

  return (
    <ExperimentResultsListContext.Provider value={{ results, columns, selection, getRowProps }}>
      <DataList columns={tracks} className="min-w-0" scrollRef={containerRef}>
        {children}
      </DataList>
    </ExperimentResultsListContext.Provider>
  );
}
