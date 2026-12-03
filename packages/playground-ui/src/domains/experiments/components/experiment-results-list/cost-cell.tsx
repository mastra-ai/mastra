import { formatCostValue } from '../comparison/comparison-metric-format';
import type { UsageCellProps } from './usage-cell-props';
import { DataList } from '@/ds/components/DataList';
import { SkeletonText } from '@/ds/components/Skeleton';

/** The estimated cost of a run. */
export function CostCell({ resultId, usage }: UsageCellProps) {
  return (
    <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-cost-${resultId}`}>
      {formatCostValue(usage?.estimatedCost, usage?.costUnit)}
    </DataList.Cell>
  );
}

/** A cost or tokens cell while the host loads the results' usage. */
export function UsageCellSkeleton() {
  return (
    <DataList.Cell role="status" aria-label="Loading usage">
      <SkeletonText className="w-10" />
    </DataList.Cell>
  );
}
