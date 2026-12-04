import type { MetricsScoresData } from '@mastra/react/hooks/metrics';
import type { ReactNode } from 'react';
import { BUCKET_AXIS } from '../lib/chart-axis';
import { CHART_COLORS } from '../lib/chart-colors';
import { metricsScores } from '../lib/scores-buckets';
import type { ScorerAverage } from '../lib/scores-buckets';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { MetricsLineChartSeries } from '@/ds/components/MetricsLineChart';
import { MetricsLineChart } from '@/ds/components/MetricsLineChart';

const TITLE = 'Scores';

/** Scores aren't problems, so no warm hues; past five scorers the colors repeat. */
const SCORER_COLORS = [
  CHART_COLORS.green,
  CHART_COLORS.sky,
  CHART_COLORS.violet,
  CHART_COLORS.teal,
  CHART_COLORS.indigo,
];

const formatScore = (score: number) => score.toFixed(2);
const axisScore = (score: number) => String(+score.toFixed(2));

/** One line per scorer. */
function scorerSeries(scorers: ScorerAverage[]): MetricsLineChartSeries[] {
  return scorers.map(({ scorerId, name }, i) => ({
    dataKey: scorerId,
    label: name,
    color: SCORER_COLORS[i % SCORER_COLORS.length] ?? CHART_COLORS.neutral,
  }));
}

export type ScoresCardProps = {
  /** `ScoresCardBody` once the scores have loaded, `ScoresCardBodySkeleton` while they load, a `ChartCardError` on failure. */
  children: ReactNode;
};

/**
 * Average result of each scorer over time, 0 to 1. The host renders this one card in every state and
 * fills its body; while a new range loads over the scores, it wraps the card in `CardUpdating`.
 */
export function ScoresCard({ children }: ScoresCardProps) {
  return <ChartCard title={TITLE}>{children}</ChartCard>;
}

export type ScoresCardBodyProps = {
  /** The scorers' averages, from `useMetricsScores`. */
  scores: MetricsScoresData;
};

/** One line per scorer once the scores have loaded. */
export function ScoresCardBody({ scores }: ScoresCardBodyProps) {
  const { scorers, buckets } = metricsScores(scores);
  return (
    <ChartArea isEmpty={scorers.length === 0}>
      <MetricsLineChart
        lineStyle="thin"
        data={buckets}
        series={scorerSeries(scorers)}
        height="fill"
        yDomain={[0, 1]}
        valueFormatter={formatScore}
        axisFormatter={axisScore}
        {...BUCKET_AXIS}
      />
    </ChartArea>
  );
}

/** The chart while the host loads the scores. */
export function ScoresCardBodySkeleton() {
  return (
    <ChartArea>
      <MetricsLineChart data={[]} series={[]} height="fill" isLoading />
    </ChartArea>
  );
}
