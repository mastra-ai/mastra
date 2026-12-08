import { Skeleton } from '@/ds/components/Skeleton';

/** Holds the place of the observational memory section while it loads. */
export function ObservationalMemorySkeleton() {
  return (
    <div data-testid="observational-memory-skeleton" className="p-4">
      <Skeleton className="h-32 w-full" />
    </div>
  );
}
