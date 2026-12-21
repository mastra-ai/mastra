'use client';

import { sideDurationMs } from '../comparison/build-comparison-rows';
import { itemMetrics } from '../comparison/item-metrics';
import { MetricRow } from '../comparison/metric-row';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { ExperimentResultPanelUsage } from './experiment-result-panel-usage';
import { Skeleton } from '@/ds/components/Skeleton';

/**
 * The run's figures while the host loads its usage. Only agent runs report usage, so their cost and tokens rows hold
 * a skeleton meanwhile and the panel doesn't shift once it lands; other runs show their duration only.
 */
export function ExperimentResultPanelUsageSkeleton() {
  const { result } = useExperimentResultPanel();
  if (!isAgentRun(result.targetType)) return <ExperimentResultPanelUsage />;
  const placeholder = <Skeleton aria-hidden className="h-4 w-14" />;
  const metrics = itemMetrics({ showUsage: true, durationMs: sideDurationMs(result), scores: [] }).map(metric =>
    metric.id === 'cost' || metric.id === 'tokens' ? { ...metric, value: placeholder } : metric,
  );
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}

const isAgentRun = (targetType: string | null | undefined) => targetType == null || targetType === 'agent';
