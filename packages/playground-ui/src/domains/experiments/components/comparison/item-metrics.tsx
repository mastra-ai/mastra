import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import type { ReactNode } from 'react';
import type { ComparisonMetric } from './comparison-metric-list';
import { ScoreReasonHoverCard } from './score-reason-hover-card';
import { ScorerLabel } from './scorer-label';
import {
  costDeltaFormatter,
  formatCostValue,
  formatDurationDelta,
  formatScore,
  formatTokenCount,
  totalTokens,
} from '@/domains/experiments/components/comparison/comparison-metric-format';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { formatDuration } from '@/utils/duration';

export interface ItemMetricScore {
  /** The score's own id: tells apart the scores one scorer gave the same item. */
  id?: string;
  scorerId: string;
  /** Shown instead of the id when known. */
  scorerName?: string;
  value: number | null;
  /** Difference against the baseline. Omitted outside of a comparison. */
  delta?: number | null;
  /** Replaces the default scorer link, e.g. with a button opening the score. */
  label?: ReactNode;
  /** Explanation from the scorer, shown in a hover card next to the value. */
  reason?: string | null;
}

export interface ItemMetricsParams {
  usage?: ExperimentItemUsage;
  /** Shows the cost and tokens lines. False when the observability storage cannot serve metrics. */
  showUsage: boolean;
  durationMs: number | null;
  costDelta?: number;
  tokenDelta?: number;
  durationDeltaMs?: number | null;
  /** Mean of the item scores, listed after the duration. Omitted to leave the line out. */
  averageScore?: { value: number | null; delta?: number };
  scores: ItemMetricScore[];
}

/** Measurable lines of one experiment item, in reading order: Cost, Duration, Avg score, Tokens, then one line per scorer. */
export function itemMetrics({
  usage,
  showUsage,
  durationMs,
  costDelta,
  tokenDelta,
  durationDeltaMs,
  averageScore,
  scores,
}: ItemMetricsParams): ComparisonMetric[] {
  const costUnit = usage?.costUnit;
  const cost: ComparisonMetric[] = showUsage
    ? [
        {
          id: 'cost',
          icon: <IconCoins />,
          label: 'Cost',
          value: formatCostValue(usage?.estimatedCost, costUnit),
          rawValue: usage?.estimatedCost,
          delta: costDelta ?? null,
          formatDelta: costDeltaFormatter(costUnit),
          higherIsBetter: false,
        },
      ]
    : [];

  const tokens: ComparisonMetric[] = showUsage
    ? [
        {
          id: 'tokens',
          icon: <IconHashtag />,
          label: 'Tokens',
          value: formatTokenCount(totalTokens(usage)),
          rawValue: totalTokens(usage),
          delta: tokenDelta ?? null,
          formatDelta: formatTokenCount,
          higherIsBetter: false,
        },
      ]
    : [];

  const duration: ComparisonMetric[] =
    durationMs == null
      ? []
      : [
          {
            id: 'duration',
            icon: <IconClock />,
            label: 'Duration',
            value: formatDuration(durationMs) ?? '-',
            rawValue: durationMs,
            delta: durationDeltaMs ?? null,
            formatDelta: formatDurationDelta,
            higherIsBetter: false,
          },
        ];

  const average: ComparisonMetric[] = averageScore
    ? [
        {
          id: 'avg-score',
          icon: <IconGauge />,
          label: 'Avg score',
          value: formatScore(averageScore.value),
          rawValue: averageScore.value,
          delta: averageScore.delta ?? null,
        },
      ]
    : [];

  return [
    ...cost,
    ...duration,
    ...average,
    ...tokens,
    ...scores.map(score => ({
      id: score.id ? `score:${score.id}` : `scorer:${score.scorerId}`,
      icon: <ScorersIcon />,
      label: score.label ?? <ScorerLabel scorerId={score.scorerId} scorerName={score.scorerName} />,
      value: score.reason?.trim() ? (
        <span className="flex items-center gap-1.5">
          {formatScore(score.value)}
          <ScoreReasonHoverCard scorerId={score.scorerId} scorerName={score.scorerName} reason={score.reason} />
        </span>
      ) : (
        formatScore(score.value)
      ),
      rawValue: score.value,
      delta: score.delta ?? null,
    })),
  ];
}
