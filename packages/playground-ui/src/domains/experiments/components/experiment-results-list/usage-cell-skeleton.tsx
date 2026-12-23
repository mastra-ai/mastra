import { DataList } from '@/ds/components/DataList';
import { Skeleton } from '@/ds/components/Skeleton';

/** A cost or tokens cell while the host loads the results' usage. */
export function UsageCellSkeleton() {
  return (
    <DataList.Cell>
      <span role="status" aria-label="Loading usage" className="flex w-full">
        <Skeleton className="h-3 w-10" />
      </span>
    </DataList.Cell>
  );
}
