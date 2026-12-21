import type { ExperimentTargetType } from '@mastra/client-js';
import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatCostLabel, formatCostValue } from './comparison/comparison-metric-format';
import { KpiCard } from '@/ds/components/KpiCard';
import { IconCoins } from '@/ds/icons/central/IconCoins';

/** The run's estimated cost, from its usage totals. */
export function ExperimentKpisCost({
  usage,
  targetType,
}: {
  usage: ExperimentItemUsage;
  targetType?: ExperimentTargetType;
}) {
  return (
    <KpiCard
      label={formatCostLabel(targetType)}
      icon={<IconCoins />}
      value={usage.estimatedCost === undefined ? '—' : formatCostValue(usage.estimatedCost, usage.costUnit)}
    />
  );
}
