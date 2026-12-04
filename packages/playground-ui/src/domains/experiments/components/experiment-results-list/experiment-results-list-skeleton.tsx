import type { ExperimentResultsListColumn } from './experiment-results-list-types';
import { DataListSkeleton } from '@/ds/components/DataList';

export interface ExperimentResultsListSkeletonProps {
  /** The columns the list will show, so the skeleton keeps their place. */
  columns: ExperimentResultsListColumn[];
  /** Whether the rows get a leading checkbox. */
  selectable?: boolean;
  /** Announced to assistive tech, e.g. `Loading results`. */
  label?: string;
}

/** The list's place while the host loads its first page: the same columns, skeleton rows. */
export function ExperimentResultsListSkeleton({
  columns,
  selectable = false,
  label = 'Loading results',
}: ExperimentResultsListSkeletonProps) {
  const tracks = [selectable ? '2rem' : '', ...columns.map(column => column.width)].filter(Boolean).join(' ');
  return (
    <div role="status" aria-label={label} className="min-w-0">
      <DataListSkeleton columns={tracks} />
    </div>
  );
}
