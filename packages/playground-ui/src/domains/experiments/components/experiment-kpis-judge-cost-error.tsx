import { KpiCard } from '@/ds/components/KpiCard';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';

/** The judge cost card when the run's usage failed to load. */
export function ExperimentKpisJudgeCostError() {
  return <KpiCard label="Judge cost" icon={<ScorersIcon />} error />;
}
