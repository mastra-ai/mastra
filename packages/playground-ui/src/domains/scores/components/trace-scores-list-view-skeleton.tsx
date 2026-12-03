import { Spinner } from '@/ds/components/Spinner';

/** `TraceScoresListView` while the host loads the span's scores. */
export function TraceScoresListViewSkeleton() {
  return (
    <div className="flex justify-center py-3">
      <Spinner size="md" variant="pulse" className="text-subtle-foreground" />
    </div>
  );
}
