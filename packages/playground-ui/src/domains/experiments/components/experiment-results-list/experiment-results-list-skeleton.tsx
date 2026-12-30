import { Fragment } from 'react';
import type { ExperimentResultsListColumn } from './experiment-results-list-types';
import { DataList } from '@/ds/components/DataList';

export interface ExperimentResultsListSkeletonProps {
  /** The columns the list will show, so the skeleton keeps their place. */
  columns: ExperimentResultsListColumn[];
  /** Whether the rows get a leading checkbox. */
  selectable?: boolean;
  /** Announced to assistive tech, e.g. `Loading results`. */
  label?: string;
}

/** The list's place while the host loads its first page: the same columns and headers over loading rows. */
export function ExperimentResultsListSkeleton({
  columns,
  selectable = false,
  label = 'Loading results',
}: ExperimentResultsListSkeletonProps) {
  const tracks = [selectable ? '2rem' : '', ...columns.map(column => column.width)].filter(Boolean).join(' ');
  return (
    <DataList columns={tracks} className="min-w-0">
      <DataList.Top>
        {selectable ? <DataList.TopCell>{null}</DataList.TopCell> : null}
        {columns.map(column => (
          <Fragment key={column.key}>{column.header}</Fragment>
        ))}
      </DataList.Top>
      <DataList.LoadingRows label={label} />
    </DataList>
  );
}
