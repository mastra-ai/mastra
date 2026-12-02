import { ComparisonSideCell, ComparisonSideCellSkeleton } from './comparison-side-cell';
import {
  ExperimentsComparisonEmpty,
  ExperimentsComparisonError,
  ExperimentsComparisonRows,
  ExperimentsComparisonSkeleton,
  ExperimentsComparisonSummary,
  ExperimentsComparisonSummarySkeleton,
  ExperimentsComparisonTitles,
} from './experiments-comparison-parts';
import { ExperimentsComparisonRoot } from './experiments-comparison-root';

/**
 * The experiments comparison as a compound component that never fetches and takes no loading flag. The host
 * loads the comparison, the experiments, their results, scores and usage, builds the rows with
 * `buildComparisonRows`, and picks each part's state.
 *
 * @example
 * if (isLoading) return <ExperimentsComparison.Skeleton />;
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
export type {
  ExperimentsComparisonRowsProps,
  ExperimentsComparisonSideControls,
  ExperimentsComparisonSummaryProps,
  ExperimentsComparisonTitlesProps,
} from './experiments-comparison-parts';
