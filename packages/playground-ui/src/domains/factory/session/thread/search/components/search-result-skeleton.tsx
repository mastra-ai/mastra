import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';

/** A global search result while its group loads: the result's icon, title and detail lines in place. */
export function SearchResultSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="flex items-start gap-3 px-2.25 py-1.75">
      <Skeleton aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div aria-hidden className="flex min-w-0 flex-1 flex-col gap-1">
        <SkeletonText line="text-label" className="h-3 w-40 max-w-full" />
        <SkeletonText line="text-meta" className="h-2.5 w-64 max-w-full" />
      </div>
    </div>
  );
}
