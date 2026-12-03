import { KpiCard } from '@/domains/metrics/components';
import { IconGauge } from '@/ds/icons/central/IconGauge';

/** The average score card while the host loads the scores. */
export function ExperimentKpisAvgScoreSkeleton() {
  return <KpiCard label="Avg score" icon={IconGauge} value="—" isLoading />;
}
