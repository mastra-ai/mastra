import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

/** Under the composer while the host loads the page of feedback: a caption header over a body line per item. */
export function FeedbackThreadListSkeleton() {
  return (
    <SkeletonRows label="Loading feedback" rows={2} className="gap-3">
      <div aria-hidden className="flex flex-col gap-1">
        <SkeletonText line="text-caption" className="h-3 w-32" />
        <SkeletonText line="text-body" className="w-3/5" />
      </div>
    </SkeletonRows>
  );
}
