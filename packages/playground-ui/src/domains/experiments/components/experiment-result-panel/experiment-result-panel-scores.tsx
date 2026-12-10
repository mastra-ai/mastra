'use client';

import { scorerNameOf } from '../../utils/scorer-names';
import type { ScorerOfScore } from '../../utils/scorer-names';
import { itemMetrics } from '../comparison/item-metrics';
import { MetricRow } from '../comparison/metric-row';
import { ExperimentResultPanelScoreButton } from './experiment-result-panel-score-button';

export type ExperimentResultPanelScore = ScorerOfScore & { id: string; score: number; reason?: string | null };

export interface ExperimentResultPanelScoresProps {
  scores: ExperimentResultPanelScore[];
  /** Opens a score (e.g. in a sibling drawer) instead of linking each scorer to its page. */
  onScoreClick?: (scoreId: string) => void;
  /** The open score, marked as pressed. */
  featuredScoreId?: string | null;
}

/** One row per score, with the scorer's reason in a hover card. */
export function ExperimentResultPanelScores({
  scores,
  onScoreClick,
  featuredScoreId,
}: ExperimentResultPanelScoresProps) {
  const metrics = itemMetrics({
    showUsage: false,
    durationMs: null,
    scores: scores.map(score => ({
      id: score.id,
      scorerId: score.scorerId,
      scorerName: scorerNameOf(score),
      value: score.score,
      reason: score.reason,
      label: onScoreClick ? (
        <ExperimentResultPanelScoreButton
          scorerName={scorerNameOf(score)}
          featured={featuredScoreId === score.id}
          onClick={() => onScoreClick(score.id)}
        />
      ) : undefined,
    })),
  });
  return metrics.map(metric => <MetricRow key={metric.id} metric={metric} />);
}
