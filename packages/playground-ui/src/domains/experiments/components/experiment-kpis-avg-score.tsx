import type { ClientScoreRowData } from '@mastra/client-js';
import { KpiCard, KpiCardSkeleton } from '@/domains/metrics/components';
import { IconGauge } from '@/ds/icons/central/IconGauge';

/** The average of every score of the run, across all scorers. */
export function ExperimentKpisAvgScore({
  scoresByItemId,
}: {
  scoresByItemId: Record<string, Array<Pick<ClientScoreRowData, 'score'>>>;
}) {
  const scores = Object.values(scoresByItemId).flat();
  const average = scores.length === 0 ? undefined : scores.reduce((sum, score) => sum + score.score, 0) / scores.length;
  return (
    <KpiCard
      label="Avg score"
      icon={IconGauge}
      value={average === undefined ? '—' : average.toFixed(3)}
      detail={average === undefined ? 'no scores' : 'across all scorers'}
    />
  );
}

/** The average score card while the host loads the scores. */
export const ExperimentKpisAvgScoreSkeleton = () => <KpiCardSkeleton label="Avg score" icon={IconGauge} />;
