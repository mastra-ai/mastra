import {
  ExperimentKpisAvgScore,
  ExperimentKpisAvgScoreSkeleton,
  ExperimentKpisCost,
  ExperimentKpisCostSkeleton,
  ExperimentKpisRoot,
  ExperimentKpisRunDuration,
  ExperimentKpisTokens,
  ExperimentKpisTokensSkeleton,
} from './experiment-kpis-parts';

/**
 * A run's headline numbers as a compound component that never fetches and takes no loading flag: the host
 * places one card per figure and picks each card's skeleton until its records arrive.
 *
 * @example
 * <ExperimentKpis>
 *   {supportsMetrics && <CostKpi />}   // the host's: `ExperimentKpis.Cost` or `.CostSkeleton`
 *   <ExperimentKpis.RunDuration experiment={experiment} avgItemDurationMs={metrics.data?.avgAgentDurationMs} />
 *   {supportsMetrics && <TokensKpi />}
 *   <AvgScoreKpi />                    // `ExperimentKpis.AvgScore` or `.AvgScoreSkeleton`
 * </ExperimentKpis>
 */
export const ExperimentKpis = Object.assign(ExperimentKpisRoot, {
  Cost: ExperimentKpisCost,
  CostSkeleton: ExperimentKpisCostSkeleton,
  RunDuration: ExperimentKpisRunDuration,
  Tokens: ExperimentKpisTokens,
  TokensSkeleton: ExperimentKpisTokensSkeleton,
  AvgScore: ExperimentKpisAvgScore,
  AvgScoreSkeleton: ExperimentKpisAvgScoreSkeleton,
});

export type { ExperimentKpisRunDurationProps } from './experiment-kpis-parts';
