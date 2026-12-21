import { Skeleton } from '@/ds/components/Skeleton';

/** Under the composer while the host loads the page of feedback. */
export function FeedbackThreadListSkeleton() {
  return (
    <div role="status" aria-label="Loading feedback" className="flex flex-col gap-4">
      {['70%', '45%'].map(width => (
        <div key={width} className="flex flex-col gap-2">
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-3.5" style={{ width }} />
        </div>
      ))}
    </div>
  );
}
