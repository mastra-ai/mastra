import { KpiCard } from '@/ds/components/KpiCard';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';

/** The tokens card when the run's usage failed to load. */
export function ExperimentKpisTokensError() {
  return <KpiCard label="Total tokens" icon={<IconHashtag />} error />;
}
