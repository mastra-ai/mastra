import { ExperimentKpisAvgScore } from './experiment-kpis-avg-score';
import { ExperimentKpisAvgScoreSkeleton } from './experiment-kpis-avg-score-skeleton';
import { ExperimentKpisCost } from './experiment-kpis-cost';
import { ExperimentKpisCostError } from './experiment-kpis-cost-error';
import { ExperimentKpisCostSkeleton } from './experiment-kpis-cost-skeleton';
import { ExperimentKpisJudgeCost } from './experiment-kpis-judge-cost';
import { ExperimentKpisJudgeCostError } from './experiment-kpis-judge-cost-error';
import { ExperimentKpisJudgeCostSkeleton } from './experiment-kpis-judge-cost-skeleton';
import { ExperimentKpisRoot } from './experiment-kpis-root';
import { ExperimentKpisRunDuration } from './experiment-kpis-run-duration';
import { ExperimentKpisTokens } from './experiment-kpis-tokens';
import { ExperimentKpisTokensError } from './experiment-kpis-tokens-error';
import { ExperimentKpisTokensSkeleton } from './experiment-kpis-tokens-skeleton';

/**
 * A run's headline numbers as a compound component that never fetches and takes no loading flag: the host
 * places one card per figure and picks each card's skeleton until its records arrive, or its error if they fail.
 *
 * @example
 * <ExperimentKpis>
 *   {supportsMetrics && <CostKpi />}   // the host's: `ExperimentKpis.Cost`, `.CostSkeleton` or `.CostError`
 *   {supportsMetrics && <JudgeCostKpi />} // `ExperimentKpis.JudgeCost`, `.JudgeCostSkeleton` or `.JudgeCostError`
 *   <ExperimentKpis.RunDuration experiment={experiment} />
 *   {supportsMetrics && <TokensKpi />}
 *   <AvgScoreKpi />                    // `ExperimentKpis.AvgScore` or `.AvgScoreSkeleton`
 * </ExperimentKpis>
 */
export const ExperimentKpis = Object.assign(ExperimentKpisRoot, {
  Cost: ExperimentKpisCost,
  CostSkeleton: ExperimentKpisCostSkeleton,
  CostError: ExperimentKpisCostError,
  JudgeCost: ExperimentKpisJudgeCost,
  JudgeCostSkeleton: ExperimentKpisJudgeCostSkeleton,
  JudgeCostError: ExperimentKpisJudgeCostError,
  RunDuration: ExperimentKpisRunDuration,
  Tokens: ExperimentKpisTokens,
  TokensSkeleton: ExperimentKpisTokensSkeleton,
  TokensError: ExperimentKpisTokensError,
  AvgScore: ExperimentKpisAvgScore,
  AvgScoreSkeleton: ExperimentKpisAvgScoreSkeleton,
});

export type { ExperimentKpisRunDurationProps } from './experiment-kpis-run-duration';
