'use client';

import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { sideDurationMs } from '../comparison/build-comparison-rows';
import { itemMetrics } from '../comparison/item-metrics';
import { MetricRow } from '../comparison/metric-row';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { Skeleton } from '@/ds/components/Skeleton';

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

/**
 * The run's figures while the host loads its usage. Only agent runs report usage, so their cost and tokens rows hold
 * a skeleton meanwhile and the panel doesn't shift once it lands; other runs show their duration only.
 */
export function ExperimentResultPanelUsageSkeleton() {
  const { result } = useExperimentResultPanel();
  if (result.targetType != null && result.targetType !== 'agent') return <ExperimentResultPanelUsage />;
  const placeholder = <Skeleton aria-hidden className="h-4 w-14" />;
  const metrics = itemMetrics({ showUsage: true, durationMs: sideDurationMs(result), scores: [] }).map(metric =>
    metric.id === 'cost' || metric.id === 'tokens' ? { ...metric, value: placeholder } : metric,
  );
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}
