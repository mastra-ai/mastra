import { formatTokenCount, totalTokens } from '../comparison/comparison-metric-format';
import type { UsageCellProps } from './usage-cell-props';
import { DataList } from '@/ds/components/DataList';

/** The input plus output tokens of a run. */
export function TokensCell({ resultId, usage }: UsageCellProps) {
  return (
    <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-tokens-${resultId}`}>
      {formatTokenCount(totalTokens(usage))}
    </DataList.Cell>
  );
}
