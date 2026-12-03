import { sideDurationMs } from './build-comparison-rows';
import type { BuildComparisonRowsParams, ComparisonRow } from './build-comparison-rows';
import { totalTokens } from './comparison-metric-format';
import type { ComparisonSideMetrics, ScorerSummary } from './comparison-side-metrics';
import { ComparisonSideSummary } from './comparison-side-summary';
import { useExperimentsComparison } from './experiments-comparison-context';
import { ExperimentsComparisonSummaryRow } from './experiments-comparison-summary-row';
import { SkeletonRows } from '@/ds/components/Skeleton';

export interface ExperimentsComparisonSummaryProps {
  /** Shows the total cost and tokens lines. False when the observability storage cannot serve metrics. */
  showUsage?: boolean;
  /** Usage of each experiment, keyed by experiment id, for the total cost and tokens. */
  usageById?: BuildComparisonRowsParams['usageById'];
}

/** Run-level figures of every column, computed from the compared items once the host has their results. */
export function ExperimentsComparisonSummary({ showUsage = false, usageById }: ExperimentsComparisonSummaryProps) {
  const { experimentIds, experimentsById, rows } = useExperimentsComparison();
  const summaries = scorerSummaries(rows, experimentIds);
  const metrics = experimentIds.map((experimentId, index): ComparisonSideMetrics => {
    const summary = usageById?.[experimentId]?.summary;
    return {
      ...columnMetrics(rows, index),
      cost: summary?.estimatedCost,
      costUnit: summary?.costUnit,
      tokens: totalTokens(summary),
    };
  });
  const baselineExperiment = experimentsById[experimentIds[0] ?? ''];

  return (
    <ExperimentsComparisonSummaryRow>
      {(experimentId, index) => {
        const experiment = experimentsById[experimentId];
        return (
          <ComparisonSideSummary
            role={index === 0 ? 'baseline' : 'contender'}
            experiment={experiment}
            summary={summaries[index]}
            metrics={metrics[index]}
            baselineMetrics={metrics[0]}
            versionMismatch={
              index > 0 && experiment && baselineExperiment
                ? experiment.datasetVersion !== baselineExperiment.datasetVersion
                : undefined
            }
            showUsage={showUsage}
          />
        );
      }}
    </ExperimentsComparisonSummaryRow>
  );
}

const columnMetrics = (rows: ComparisonRow[], index: number): ComparisonSideMetrics => {
  const sides = rows.flatMap(row => {
    const side = row.sides[index];
    return side?.present ? [side] : [];
  });
  return {
    errorCount: sides.filter(side => side.error).length,
    averageScore: mean(sides.flatMap(side => side.scores.map(score => score.value)).filter(isNumber)),
    averageDurationMs: mean(sides.map(sideDurationMs).filter(isNumber)),
  };
};

/** Per-scorer averages for each column; contenders also carry their delta against the baseline. */
const scorerSummaries = (rows: ComparisonRow[], experimentIds: string[]): ScorerSummary[][] => {
  const scorerIds = [
    ...new Set(rows.flatMap(row => row.sides.flatMap(side => side.scores.map(score => score.scorerId)))),
  ].toSorted();
  return experimentIds.map((_, index) =>
    scorerIds.map(scorerId => {
      const value = average(rows, index, scorerId);
      const baseline = average(rows, 0, scorerId);
      const delta = index > 0 && value != null && baseline != null ? value - baseline : null;
      return { scorerId, average: value, delta };
    }),
  );
};

const average = (rows: ComparisonRow[], index: number, scorerId: string) =>
  mean(
    rows
      .map(row => row.sides[index]?.scores.find(score => score.scorerId === scorerId)?.value ?? null)
      .filter(isNumber),
  );

const isNumber = (value: number | null): value is number => value != null;

const mean = (values: number[]) =>
  values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** The summary row while the host loads the results its figures come from. */
export const ExperimentsComparisonSummarySkeleton = () => (
  <ExperimentsComparisonSummaryRow>
    {() => <SkeletonRows label="Loading summary" className="gap-2" rowClassName="h-4 w-1/2" />}
  </ExperimentsComparisonSummaryRow>
);
