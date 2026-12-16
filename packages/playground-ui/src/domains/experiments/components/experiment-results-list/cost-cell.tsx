import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatCostValue } from '../comparison/comparison-metric-format';
import { DataList } from '@/ds/components/DataList';

export interface CostCellProps {
  resultId: string;
  /** The cost of the run's trace; a result without a trace shows a dash. */
  usage?: Pick<ExperimentItemUsage, 'estimatedCost' | 'costUnit'>;
}

/** The estimated cost of a run. */
export function CostCell({ resultId, usage }: CostCellProps) {
  return (
    <DataList.Cell numeric data-testid={`result-cost-${resultId}`}>
      {formatCostValue(usage?.estimatedCost, usage?.costUnit)}
    </DataList.Cell>
  );
}
