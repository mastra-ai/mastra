import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatTokenCount, totalTokens } from '../comparison/comparison-metric-format';
import { DataList } from '@/ds/components/DataList';

export interface TokensCellProps {
  resultId: string;
  /** The token usage of the run's trace; a result without a trace shows a dash. */
  usage?: Pick<ExperimentItemUsage, 'inputTokens' | 'outputTokens'>;
}

/** The input plus output tokens of a run. */
export function TokensCell({ resultId, usage }: TokensCellProps) {
  return (
    <DataList.Cell numeric data-testid={`result-tokens-${resultId}`}>
      {formatTokenCount(totalTokens(usage))}
    </DataList.Cell>
  );
}
