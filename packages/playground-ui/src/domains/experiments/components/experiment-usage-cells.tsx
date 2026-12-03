import type { ExperimentListMetrics } from '@mastra/react/hooks/experiments';
import { formatCostValue, totalTokens } from './comparison/comparison-metric-format';
import { ExperimentMetricCell } from './experiment-metric-cell';
import { formatCompactNumber } from '@/utils/cost';
import { formatDuration } from '@/utils/duration';

export interface ExperimentUsageCellsProps {
  /** The experiment's totals; an experiment without any metric shows dashes. */
  metrics?: ExperimentListMetrics;
}

/** The avg duration, tokens and cost cells of an experiment row. */
export function ExperimentUsageCells({ metrics }: ExperimentUsageCellsProps) {
  const avgDurationMs = metrics?.avgDurationMs === undefined ? undefined : Math.round(metrics.avgDurationMs);
  return (
    <>
      <ExperimentMetricCell value={avgDurationMs} format={formatDuration} />
      <ExperimentMetricCell value={totalTokens(metrics)} format={formatCompactNumber} />
      <ExperimentMetricCell
        value={metrics?.estimatedCost}
        format={value => formatCostValue(value, metrics?.costUnit)}
      />
    </>
  );
}
