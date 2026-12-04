import { ComparisonSideCellSkeleton } from './comparison-side-cell';
import { columnLabel } from './constants';
import { comparisonCell, comparisonGridRow } from './experiments-comparison-grid';
import { ExperimentsComparisonRoot } from './experiments-comparison-root';
import { ExperimentsComparisonSummarySkeleton } from './experiments-comparison-summary';
import { ExperimentsComparisonTitles } from './experiments-comparison-titles';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { cn } from '@/utils/cn';

const SKELETON_ROWS = 4;

export interface ExperimentsComparisonSkeletonProps {
  /** The compared experiments, baseline first: the skeleton has their columns and badges. */
  experimentIds: string[];
  /** Makes the given contender the baseline: it needs only the ids, so the badges work while the table loads. */
  onSetBaseline?: (experimentId: string) => void;
}

/** The table while the host loads the comparison: its columns and badges, with skeleton summary and item rows. */
export function ExperimentsComparisonSkeleton({ experimentIds, onSetBaseline }: ExperimentsComparisonSkeletonProps) {
  return (
    <ExperimentsComparisonRoot experimentIds={experimentIds} experimentsById={{}} rows={[]}>
      <ExperimentsComparisonTitles onSetBaseline={onSetBaseline} />
      <ExperimentsComparisonSummarySkeleton />
      <div role="status" aria-label="Loading comparison" className="contents">
        {Array.from({ length: SKELETON_ROWS }, (_, row) => (
          <div key={row} aria-hidden className={cn(comparisonGridRow, 'border-b')}>
            <div className={cn(comparisonCell, 'grid content-start gap-2')}>
              <SkeletonText line="text-caption" className="h-3 w-12" />
              <Skeleton className="h-20 w-full" />
            </div>
            {experimentIds.map((experimentId, index) => (
              <div key={experimentId} aria-label={columnLabel(index)} className={comparisonCell}>
                <ComparisonSideCellSkeleton />
              </div>
            ))}
          </div>
        ))}
      </div>
    </ExperimentsComparisonRoot>
  );
}
