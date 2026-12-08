import { Skeleton } from '../../../ds/components/Skeleton';

/** Holds the place of the observational memory panel body while its data loads. */
export function MemoryStudioPanelSkeleton() {
  return (
    <div data-testid="memory-studio-loading" className="flex flex-1 flex-col gap-3 p-4">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}
