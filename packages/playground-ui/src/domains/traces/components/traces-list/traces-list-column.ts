import type { ReactNode } from 'react';
import type { TracesListViewTrace } from './traces-list-types';
import type { DataListAlign } from '@/ds/components/DataList';

/**
 * One column of a `TracesList`: its persisted key, its grid track, its header cell and the cell it draws
 * for a row. Header and rows read the same list, so a column is defined once.
 */
export type TracesListColumn = {
  /** Stable id: the React key and the persisted column order (`startTime`, `custom:threadId`, `metadata:region`…). */
  key: string;
  /** The column's grid track, e.g. `7rem` or `minmax(8rem,1fr)`. */
  width: string;
  /** The `align` its header and cells have, so the loading rows match. Defaults to `start`. */
  align?: DataListAlign;
  /** The header cell, e.g. `<TracesDataList.TopCell>Model</TracesDataList.TopCell>`. */
  header: ReactNode;
  /** The cell drawn for a row. */
  cell: (row: TracesListViewTrace) => ReactNode;
};
