import type { ReactNode } from 'react';
import type { ComparisonColumn } from './build-comparison-rows';
import { ComparisonRowView } from './comparison-row-view';
import type { ComparisonSideCellProps } from './comparison-side-cell';
import { useExperimentsComparison } from './experiments-comparison-context';

/** What a row hands the side it renders: the output expansion it shares with its other sides, and the trace opener. */

export type ExperimentsComparisonSideControls = Pick<
  ComparisonSideCellProps,
  'outputExpanded' | 'onOutputExpandedChange' | 'onShowTrace'
>;

export interface ExperimentsComparisonRowsProps {
  /**
   * One experiment's side of a row: `ExperimentsComparison.SideCell` once the host has the results,
   * `ExperimentsComparison.SideCellSkeleton` while it loads them.
   */
  side: (column: ComparisonColumn, controls: ExperimentsComparisonSideControls) => ReactNode;
}

/** Every compared item, one row each. */
export function ExperimentsComparisonRows({ side }: ExperimentsComparisonRowsProps) {
  const { rows } = useExperimentsComparison();
  return rows.map(row => <ComparisonRowView key={row.itemId} row={row} side={side} />);
}
