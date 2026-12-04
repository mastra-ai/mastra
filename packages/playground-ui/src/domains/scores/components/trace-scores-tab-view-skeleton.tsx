import { MetricsKpiCard } from '@/ds/components/MetricsKpiCard';
import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

/** `TraceScoresTabView` while the host loads the span's scores: score cards where the scorings will be. */
export function TraceScoresTabViewSkeleton() {
  return (
    <SkeletonRows label="Loading scores" rows={2} className="grid content-start gap-3">
      <MetricsKpiCard busy className="min-w-0">
        <div aria-hidden className="grid gap-1">
          <SkeletonText line="text-body-sm" className="w-28" />
          <SkeletonText line="text-title" className="h-6 w-12" />
          <SkeletonText line="text-meta" className="h-3 w-40" />
        </div>
      </MetricsKpiCard>
    </SkeletonRows>
  );
}
