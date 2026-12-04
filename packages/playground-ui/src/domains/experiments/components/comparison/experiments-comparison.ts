import { ComparisonSideCell, ComparisonSideCellSkeleton } from './comparison-side-cell';
import { ExperimentsComparisonEmpty } from './experiments-comparison-empty';
import { ExperimentsComparisonError } from './experiments-comparison-error';
import { ExperimentsComparisonRoot } from './experiments-comparison-root';
import { ExperimentsComparisonRows } from './experiments-comparison-rows';
import { ExperimentsComparisonSkeleton } from './experiments-comparison-skeleton';
import { ExperimentsComparisonSummary, ExperimentsComparisonSummarySkeleton } from './experiments-comparison-summary';
import { ExperimentsComparisonTitles } from './experiments-comparison-titles';

/**
 * The experiments comparison as a compound component that never fetches and takes no loading flag. The host
 * loads the comparison, the experiments, their results, scores and usage, builds the rows with
 * `buildComparisonRows`, and picks each part's state.
 *
 * @example
 * if (isLoading) return <ExperimentsComparison.Skeleton experimentIds={ids} />;
 * if (error) return <ExperimentsComparison.Error error={error} />;
 * if (comparison.items.length === 0) return <ExperimentsComparison.Empty />;
 *
 * <ExperimentsComparison experimentIds={ids} experimentsById={experimentsById} rows={rows}>
 *   <ExperimentsComparison.Titles onSetBaseline={onSetBaseline} />
 *   {resultsLoading ? <ExperimentsComparison.SummarySkeleton /> : <ExperimentsComparison.Summary />}
 *   <ExperimentsComparison.Rows
 *     side={(column, controls) => resultsLoading ? <ExperimentsComparison.SideCellSkeleton /> : (
 *       <ExperimentsComparison.SideCell column={column} {...controls} />
 *     )}
 *   />
 * </ExperimentsComparison>
 */
export const ExperimentsComparison = Object.assign(ExperimentsComparisonRoot, {
  Titles: ExperimentsComparisonTitles,
  Summary: ExperimentsComparisonSummary,
  SummarySkeleton: ExperimentsComparisonSummarySkeleton,
  Rows: ExperimentsComparisonRows,
  SideCell: ComparisonSideCell,
  SideCellSkeleton: ComparisonSideCellSkeleton,
  Skeleton: ExperimentsComparisonSkeleton,
  Error: ExperimentsComparisonError,
  Empty: ExperimentsComparisonEmpty,
});

export { useExperimentsComparison } from './experiments-comparison-context';
export type { ExperimentsComparisonContextValue } from './experiments-comparison-context';
export type { ExperimentsComparisonProps } from './experiments-comparison-root';
export type { ExperimentsComparisonSkeletonProps } from './experiments-comparison-skeleton';
export type { ExperimentsComparisonRowsProps, ExperimentsComparisonSideControls } from './experiments-comparison-rows';
export type { ExperimentsComparisonSummaryProps } from './experiments-comparison-summary';
export type { ExperimentsComparisonTitlesProps } from './experiments-comparison-titles';
