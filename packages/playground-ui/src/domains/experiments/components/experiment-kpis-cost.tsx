import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatCostLabel, formatCostValue } from './comparison/comparison-metric-format';
import { KpiCard } from '@/ds/components/KpiCard';
import { IconCoins } from '@/ds/icons/central/IconCoins';

/** The run's estimated cost, from its usage totals. */
export function ExperimentKpisCost({ usage, targetType }: { usage: ExperimentItemUsage; targetType?: string | null }) {
  return (
    <KpiCard
      label={formatCostLabel(targetType)}
      icon={<IconCoins />}
      value={usage.estimatedCost === undefined ? '—' : formatCostValue(usage.estimatedCost, usage.costUnit)}
    />
  );
}
