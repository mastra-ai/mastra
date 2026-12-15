import { Skeleton } from '@/ds/components/Skeleton';

/** Holds the hits' place while the host searches. */
export function WorkspaceSearchResultsSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-2 p-2">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}
