'use client';

import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { sideDurationMs } from '../comparison/build-comparison-rows';
import { itemMetrics } from '../comparison/item-metrics';
import { MetricRow } from '../comparison/metric-row';
import { useExperimentResultPanel } from './experiment-result-panel-context';

/** Cost, duration and tokens of the run. Without `usage` (a workflow, or a store without metrics), only the duration. */
export function ExperimentResultPanelUsage({ usage }: { usage?: ExperimentItemUsage }) {
  const { result } = useExperimentResultPanel();
  const metrics = itemMetrics({
    usage,
    showUsage: usage !== undefined,
    durationMs: sideDurationMs(result),
    scores: [],
  });
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}
