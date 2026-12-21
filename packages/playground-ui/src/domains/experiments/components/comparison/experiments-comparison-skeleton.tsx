import { Spinner } from '@/ds/components/Spinner';

/** The table's place while the host loads the comparison and the compared experiments. */
export function ExperimentsComparisonSkeleton() {
  // Centred on the viewport, like the app boot spinner, so swapping from one to the other doesn't shift.
  return (
    <div className="pointer-events-none fixed inset-0 flex items-center justify-center">
      <Spinner />
    </div>
  );
}
