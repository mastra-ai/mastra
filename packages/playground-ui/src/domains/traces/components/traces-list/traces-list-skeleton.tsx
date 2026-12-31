import type { ReactNode } from 'react';
import type { TracesListColumn } from './traces-list-column';
import { TracesListHeader } from './traces-list-header';
import { TracesListRoot } from './traces-list-root';
import { DataListSkeletonRows } from '@/ds/components/DataList';

export type TracesListSkeletonProps = {
  /** The columns the list will show, so the headers stay put once the rows arrive. */
  columns: TracesListColumn[];
  listId: string;
  /** Announced while loading, e.g. `Loading traces`. */
  label: string;
  /** The column headers, e.g. the explorer's sortable ones; plain headers when omitted. */
  header?: ReactNode;
};

/** The list while the host loads its first page: the same columns and headers, skeleton rows under them. */
export function TracesListSkeleton({ columns, listId, label, header = <TracesListHeader /> }: TracesListSkeletonProps) {
  return (
    <div role="status" aria-label={label} className="h-full min-h-0">
      <TracesListRoot rows={[]} columns={columns} listId={listId}>
        {header}
        <DataListSkeletonRows columnCount={columns.length} />
      </TracesListRoot>
    </div>
  );
}
