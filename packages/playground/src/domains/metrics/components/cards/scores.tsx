import { CardUpdating } from '@mastra/playground-ui/domains/metrics/components/card-updating';
import { ChartCardError } from '@mastra/playground-ui/domains/metrics/components/chart-card-error';
import {
  ScoresCard,
  ScoresCardBody,
  ScoresCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/scores-card';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { useMetricsScores } from '@mastra/react/hooks/metrics';
import type { MetricsScoresData } from '@mastra/react/hooks/metrics';
import type { UseQueryResult } from '@tanstack/react-query';

/** Average result of each scorer over time. */
export function Scores() {
  const scores = useMetricsScores(useMetricsFilters());
  return (
    <CardUpdating updating={scores.isPlaceholderData}>
      <ScoresCard>
        <ScoresBody scores={scores} />
      </ScoresCard>
    </CardUpdating>
  );
}

/** The card's body in every state of the scores. */
function ScoresBody({ scores }: { scores: UseQueryResult<MetricsScoresData> }) {
  if (scores.isPending) return <ScoresCardBodySkeleton />;
  if (scores.isError) return <ChartCardError />;
  return <ScoresCardBody scores={scores.data} />;
}
