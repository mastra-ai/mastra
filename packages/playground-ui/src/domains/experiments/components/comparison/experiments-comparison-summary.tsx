import { sideDurationMs } from './build-comparison-rows';
import type { BuildComparisonRowsParams, ComparisonRow } from './build-comparison-rows';
import { totalTokens } from './comparison-metric-format';
import type { ComparisonSideMetrics, ScorerSummary } from './comparison-side-metrics';
import { ComparisonSideSummary } from './comparison-side-summary';
import { useExperimentsComparison } from './experiments-comparison-context';
import { ExperimentsComparisonSummaryRow } from './experiments-comparison-summary-row';

export interface ExperimentsComparisonSummaryProps {
  /** Shows the total cost, judge cost and tokens lines. False when the observability storage cannot serve metrics. */
  showUsage?: boolean;
  /** Usage of each experiment, keyed by experiment id, for the total cost, judge cost and tokens. */
  usageById?: BuildComparisonRowsParams['usageById'];
}

/** Run-level figures of every column, computed from the compared items once the host has their results. */
export function ExperimentsComparisonSummary({ showUsage = false, usageById }: ExperimentsComparisonSummaryProps) {
  const { experimentIds, experimentsById, rows } = useExperimentsComparison();
  const summaries = scorerSummaries(rows, experimentIds);
  const metrics = experimentIds.map((experimentId, index): ComparisonSideMetrics => {
    const summary = usageById?.[experimentId]?.summary;
    const judge = usageById?.[experimentId]?.judge;
    return {
      ...columnMetrics(rows, index),
      cost: summary?.estimatedCost,
      costUnit: summary?.costUnit,
      judgeCost: judge?.estimatedCost,
      judgeCostUnit: judge?.costUnit,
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
  const scores = rows.flatMap(row => row.sides.flatMap(side => side.scores));
  const scorerNames = new Map(scores.map(score => [score.scorerId, score.scorerName]));
  const scorerIds = [...scorerNames.keys()].toSorted();
  return experimentIds.map((_, index) =>
    scorerIds.map(scorerId => {
      const value = average(rows, index, scorerId);
      const baseline = average(rows, 0, scorerId);
      const delta = index > 0 && value != null && baseline != null ? value - baseline : null;
      return { scorerId, scorerName: scorerNames.get(scorerId), average: value, delta };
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
