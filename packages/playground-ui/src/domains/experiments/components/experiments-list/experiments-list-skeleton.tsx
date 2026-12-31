import { experimentsListColumns } from './helpers';
import { DataListSkeleton } from '@/ds/components/DataList';

export interface ExperimentsListSkeletonProps {
  /** Whether the list will show the usage columns, so the skeleton keeps their place. */
  showUsage?: boolean;
}

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export function ExperimentsListSkeleton({ showUsage = false }: ExperimentsListSkeletonProps) {
  return (
    <div role="status" aria-label="Loading experiments" className="h-full min-h-0">
      <DataListSkeleton columns={experimentsListColumns({ showUsage })} />
    </div>
  );
}
