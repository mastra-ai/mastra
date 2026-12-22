import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';

export interface UsageCellProps {
  resultId: string;
  /** Token usage and cost of the run's trace; a result without a trace shows a dash. */
  usage?: Pick<ExperimentItemUsage, 'inputTokens' | 'outputTokens' | 'estimatedCost' | 'costUnit'>;
}
