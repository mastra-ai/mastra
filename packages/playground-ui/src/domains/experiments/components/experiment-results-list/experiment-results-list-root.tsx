'use client';

import type { ReactNode } from 'react';
import { ExperimentResultsListContext } from './experiment-results-list-context';
import { ExperimentResultsListHeader } from './experiment-results-list-header';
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
  const tracks = gridTracks(columns, Boolean(selection));

  return (
    <ExperimentResultsListContext.Provider value={{ results, columns, selection, getRowProps }}>
      <DataList columns={tracks} className="min-w-0" scrollRef={containerRef}>
        {children}
      </DataList>
    </ExperimentResultsListContext.Provider>
  );
}

const gridTracks = (columns: ExperimentResultsListColumn[], selectable: boolean) =>
  [selectable ? '2rem' : '', ...columns.map(column => column.width)].filter(Boolean).join(' ');

export interface ExperimentResultsListSkeletonProps {
  /** The columns the list will show, so the skeleton keeps their place. */
  columns: ExperimentResultsListColumn[];
  /** Whether the rows get a leading checkbox. */
  selectable?: boolean;
  /** Announced to assistive tech, e.g. `Loading results`. */
  label?: string;
}

const noSelection: ExperimentResultsListSelection = { selectedIds: new Set(), onToggle: () => {} };

/** The list's place while the host loads its first page: the real header over skeleton rows. */
export const ExperimentResultsListSkeleton = ({
  columns,
  selectable = false,
  label = 'Loading results',
}: ExperimentResultsListSkeletonProps) => (
  <ExperimentResultsListRoot results={[]} columns={columns} selection={selectable ? noSelection : undefined}>
    <ExperimentResultsListHeader />
    <DataList.LoadingRows label={label} />
  </ExperimentResultsListRoot>
);
