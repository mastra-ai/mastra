import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

/** `TraceScoresListView` while the host loads the span's scores: score lines where the scorings will be. */
export function TraceScoresListViewSkeleton() {
  return (
    <SkeletonRows label="Loading scores" rows={2} className="grid gap-y-1">
      <div aria-hidden className="grid min-h-6 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4">
        <SkeletonText className="w-32" />
        <SkeletonText className="w-10" />
      </div>
    </SkeletonRows>
  );
}
