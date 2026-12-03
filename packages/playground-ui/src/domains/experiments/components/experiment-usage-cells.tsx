import type { DatasetExperiment } from '@mastra/client-js';
import type { ExperimentListMetrics } from '@mastra/react/hooks/experiments';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { formatCostValue, totalTokens } from './comparison/comparison-metric-format';
import { ExperimentMetricCell } from './experiment-metric-cell';
import { DataList } from '@/ds/components/DataList';
import { SkeletonText } from '@/ds/components/Skeleton';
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

/** The usage cells while the host loads the experiments' metrics: one status for the row's three cells. */
export function ExperimentUsageCellsSkeleton({ experiment }: { experiment: DatasetExperiment }) {
  const label = `Loading usage for ${getExperimentDisplayName(experiment)}`;
  return [label, undefined, undefined].map((ariaLabel, index) => (
    <DataList.Cell
      key={index}
      role={ariaLabel && 'status'}
      aria-label={ariaLabel}
      aria-hidden={!ariaLabel || undefined}
    >
      <SkeletonText className="mx-auto w-10" />
    </DataList.Cell>
  ));
}
