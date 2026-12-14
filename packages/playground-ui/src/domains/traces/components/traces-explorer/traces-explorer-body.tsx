import type { ReactNode } from 'react';
import { NoTracesInfo } from '../no-traces-info';
import { useTracesFilters, useTracesList, useTracesSelection } from './traces-explorer-context';
import { ObservabilityListBody } from '@/domains/observability/components/observability-list-body';

export type TracesExplorerBodyProps = {
  /** Controls at the top of the body, above the list (filters, columns…). */
  toolbar?: ReactNode;
  /** Full-width chart between the toolbar and the list, e.g. `<TracesExplorer.Histogram />`. Hidden with the fallback and the empty state. */
  chart?: ReactNode;
  /**
   * Stands in for the list (and hides the chart), e.g. `<TracesExplorer.ListError />` when the host's list
   * request failed, or the host's own error with a retry.
   */
  fallback?: ReactNode;
  /**
   * The list's place: `TracesExplorer.ListSkeleton` while the host loads the first page, then
   * `TracesExplorer.List`, next to `TracesExplorer.Panel`.
   */
  children: ReactNode;
};

/**
 * The traces page body without its page frame, for hosts that own the header (e.g. a shared router layout).
 * Once the host has rows and none match, it shows the empty state in the list's place.
 */
export function TracesExplorerBody({ toolbar, chart, fallback, children }: TracesExplorerBodyProps) {
  const { rows } = useTracesList();
  const { filters, dateFrom, dateTo, contentFiltersApplied } = useTracesFilters();
  const { selectedTraceId } = useTracesSelection();

  const isEmpty = rows?.length === 0 && !contentFiltersApplied && !selectedTraceId;
  const empty = isEmpty ? (
    <NoTracesInfo datePreset={filters.datePreset} dateFrom={dateFrom} dateTo={dateTo} />
  ) : undefined;

  return (
    <>
      <h1 className="sr-only">Traces</h1>
      <ObservabilityListBody toolbar={toolbar} chart={chart} fallback={fallback || empty}>
        {children}
      </ObservabilityListBody>
    </>
  );
}
