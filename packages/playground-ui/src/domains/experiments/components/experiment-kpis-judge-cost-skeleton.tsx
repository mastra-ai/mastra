import { KpiCard } from '@/ds/components/KpiCard';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';

/** The judge cost card while the host waits for the run's usage (the run still runs, or its usage loads). */
export function ExperimentKpisJudgeCostSkeleton() {
  return <KpiCard label="Judge cost" icon={<ScorersIcon />} isLoading />;
}
