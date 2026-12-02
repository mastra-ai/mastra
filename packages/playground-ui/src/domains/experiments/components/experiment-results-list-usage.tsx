import { formatCostValue, formatTokenCount, totalTokens } from './comparison/comparison-metric-format';
import { DataList } from '@/ds/components/DataList';
import { Skeleton } from '@/ds/components/Skeleton';

export interface ExperimentResultsListUsageProps {
  resultId: string;
  /** Token usage and cost of the run's trace; a result without a trace shows dashes. */
  usage?: { inputTokens?: number; outputTokens?: number; estimatedCost?: number; costUnit?: string };
}

/** The Cost and Tokens cells of a result row. */
export function ExperimentResultsListUsage({ resultId, usage }: ExperimentResultsListUsageProps) {
  return (
    <>
      <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-cost-${resultId}`}>
        {formatCostValue(usage?.estimatedCost, usage?.costUnit)}
      </DataList.Cell>
      <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-tokens-${resultId}`}>
        {formatTokenCount(totalTokens(usage))}
      </DataList.Cell>
    </>
  );
}

/** The Cost and Tokens cells while the host loads the results' usage. */
export function ExperimentResultsListUsageSkeleton({ resultId }: Pick<ExperimentResultsListUsageProps, 'resultId'>) {
  return (
    <>
      <DataList.Cell data-testid={`result-cost-${resultId}`}>
        <span role="status" aria-label="Loading usage" className="flex w-full">
          <Skeleton className="h-3 w-10" />
        </span>
      </DataList.Cell>
      <DataList.Cell data-testid={`result-tokens-${resultId}`}>
        <Skeleton className="h-3 w-10" />
      </DataList.Cell>
    </>
  );
}
