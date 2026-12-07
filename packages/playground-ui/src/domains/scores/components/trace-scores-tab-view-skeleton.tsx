import { Spinner } from '@/ds/components/Spinner';

/** `TraceScoresTabView` while the host loads the span's scores. */
export function TraceScoresTabViewSkeleton() {
  return (
    <div className="flex justify-center py-6">
      <Spinner size="md" variant="pulse" className="text-subtle-foreground" />
    </div>
  );
}
