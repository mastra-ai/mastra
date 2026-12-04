import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatCostValue } from './comparison/comparison-metric-format';
import { KpiCard } from '@/domains/metrics/components';
import { IconCoins } from '@/ds/icons/central/IconCoins';

/** The run's estimated cost, from its usage totals. */
export function ExperimentKpisCost({ usage }: { usage: ExperimentItemUsage }) {
  return (
    <KpiCard
      label="Total cost"
      icon={IconCoins}
      value={usage.estimatedCost === undefined ? '—' : formatCostValue(usage.estimatedCost, usage.costUnit)}
      detail="estimated"
    />
  );
}
