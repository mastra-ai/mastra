import type { ExperimentTargetType } from '@mastra/client-js';
import { formatCostLabel } from './comparison/comparison-metric-format';
import { KpiCard } from '@/ds/components/KpiCard';
import { IconCoins } from '@/ds/icons/central/IconCoins';

/** The cost card while the host waits for the run's usage (the run still runs, or its usage loads). */
export function ExperimentKpisCostSkeleton({ targetType }: { targetType?: ExperimentTargetType }) {
  return <KpiCard label={formatCostLabel(targetType)} icon={<IconCoins />} isLoading />;
}
