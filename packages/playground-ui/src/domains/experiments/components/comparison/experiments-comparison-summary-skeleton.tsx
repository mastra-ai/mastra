import { ExperimentsComparisonSummaryRow } from './experiments-comparison-summary-row';
import { Skeleton } from '@/ds/components/Skeleton';

/** The summary row while the host loads the results its figures come from. */
export function ExperimentsComparisonSummarySkeleton() {
  return (
    <ExperimentsComparisonSummaryRow>
      {() => (
        <div role="status" aria-label="Loading summary" className="flex flex-col gap-2">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/3" />
        </div>
      )}
    </ExperimentsComparisonSummaryRow>
  );
}
