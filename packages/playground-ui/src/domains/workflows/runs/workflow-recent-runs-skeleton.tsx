import { Skeleton } from '@/ds/components/Skeleton';

export function WorkflowRecentRunsSkeleton() {
  return (
    <div role="status" aria-label="Loading workflow runs" className="p-4">
      <Skeleton className="h-32" />
    </div>
  );
}
