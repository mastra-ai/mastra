import { KpiCard } from '@/domains/metrics/components';
import { IconCoins } from '@/ds/icons/central/IconCoins';

/** The cost card while the host waits for the run's usage (the run still runs, or its usage loads). */
export function ExperimentKpisCostSkeleton() {
  return <KpiCard label="Total cost" icon={IconCoins} value="—" isLoading />;
}
