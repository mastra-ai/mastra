import type { DatasetExperiment } from '@mastra/client-js';
import type { ExperimentListMetrics } from '@mastra/react/hooks/experiments';
import { getExperimentDisplayName } from '../utils/experiment-display-name';
import { formatCostValue, totalTokens } from './comparison/comparison-metric-format';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';
import { formatCompactNumber } from '@/utils/cost';
import { formatDuration } from '@/utils/duration';

export function MetricCell({ value, format }: { value?: number; format: (value: number) => string | undefined }) {
  const formatted = value === undefined ? undefined : format(value);
  return (
    <DataList.TextCell className="text-center tabular-nums">
      {formatted ?? <span className="text-subtle-foreground">—</span>}
    </DataList.TextCell>
  );
}

export interface ExperimentUsageCellsProps {
  /** The experiment's totals; an experiment without any metric shows dashes. */
  metrics?: ExperimentListMetrics;
}

/** The avg duration, tokens and cost cells of an experiment row. */
export function ExperimentUsageCells({ metrics }: ExperimentUsageCellsProps) {
  const avgDurationMs = metrics?.avgDurationMs === undefined ? undefined : Math.round(metrics.avgDurationMs);
  return (
    <>
      <MetricCell value={avgDurationMs} format={formatDuration} />
      <MetricCell value={totalTokens(metrics)} format={formatCompactNumber} />
      <MetricCell value={metrics?.estimatedCost} format={value => formatCostValue(value, metrics?.costUnit)} />
    </>
  );
}

function UsageStateCells({ label, text }: { label: string; text: string }) {
  return (
    <>
      <DataList.Cell className="text-center">
        <Txt as="span" variant="caption" tone="muted" aria-label={label}>
          {text}
        </Txt>
      </DataList.Cell>
      <DataList.Cell aria-hidden>{null}</DataList.Cell>
      <DataList.Cell aria-hidden>{null}</DataList.Cell>
    </>
  );
}

/** The usage cells while the host loads the experiments' metrics. */
export function ExperimentUsageCellsSkeleton({ experiment }: { experiment: DatasetExperiment }) {
  return <UsageStateCells label={`Loading usage for ${getExperimentDisplayName(experiment)}`} text="…" />;
}

/** The usage cells when the host failed to load the experiments' metrics. */
export function ExperimentUsageCellsError({ experiment }: { experiment: DatasetExperiment }) {
  return <UsageStateCells label={`Usage unavailable for ${getExperimentDisplayName(experiment)}`} text="Unavailable" />;
}
