import { formatCostValue } from '../comparison/comparison-metric-format';
import type { UsageCellProps } from './usage-cell-props';
import { DataList } from '@/ds/components/DataList';

/** The estimated cost of a run. */
export function CostCell({ resultId, usage }: UsageCellProps) {
  return (
    <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-cost-${resultId}`}>
      {formatCostValue(usage?.estimatedCost, usage?.costUnit)}
    </DataList.Cell>
  );
}
