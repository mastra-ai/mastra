import { KpiCardSkeleton } from '@/domains/metrics/components';
import { IconGauge } from '@/ds/icons/central/IconGauge';

/** The average score card while the host loads the scores. */
export function ExperimentKpisAvgScoreSkeleton() {
  return <KpiCardSkeleton label="Avg score" icon={IconGauge} />;
}
