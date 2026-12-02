import type { ReactNode } from 'react';
import { TracesListView } from '../traces-list-view';
import type { TracesListViewProps, TracesListViewTrace } from '../traces-list-view';
import type { TracesSortField } from './traces-explorer-actions';
import {
  useTraceUsageColumns,
  useTracesConfig,
  useTracesFilters,
  useTracesList,
  useTracesSelection,
} from './traces-explorer-context';
import type { TracesExplorerUsage } from './traces-explorer-data';
import { useTracesFilterBar } from './use-traces-filter-bar';

export type TracesExplorerListProps = {
  /** Token and estimated-cost totals by trace id, for the usage columns (Studio: `useTracesUsageQuery`). */
  usage?: TracesExplorerUsage;
  /**
   * Under the rows: `TracesExplorer.LoadMore` while the host has another page, `TracesExplorer.LoadingMore`
   * while it loads it.
   */
  footer?: ReactNode;
  /** The full error of a failed row, in its hover card (e.g. a host part that loads the span). */
  errorDetails?: TracesListViewProps['errorDetails'];
};

/** The listed traces, sortable, with the open one featured. Renders nothing until the host has rows. */
export function TracesExplorerList({ usage, footer, errorDetails }: TracesExplorerListProps) {
  const { listId, withTimeToFirstChunkSort, withTimeToFirstTokenSort } = useTracesConfig();
  const { rows, sort, onSortChange } = useTracesList();
  const { filtersApplied } = useTracesFilters();
  const { onFilterByField } = useTracesFilterBar();
  const { selectedTraceId, selectTrace, closeTrace } = useTracesSelection();
  const { displayedPreferences } = useTraceUsageColumns();
  const sortableFields: TracesSortField[] = ['startedAt'];
  if (withTimeToFirstChunkSort) sortableFields.push('timeToFirstChunkMs');
  if (withTimeToFirstTokenSort) sortableFields.push('timeToFirstTokenMs');

  if (!rows) return null;

  // Clicking the open row closes it; any other row opens.
  const handleTraceClick = (trace: TracesListViewTrace) => {
    if (trace.traceId === selectedTraceId) closeTrace();
    else selectTrace(trace.traceId);
  };

  return (
    <TracesListView
      listId={listId}
      traces={rows}
      footer={footer}
      errorDetails={errorDetails}
      filtersApplied={filtersApplied}
      featuredTraceId={selectedTraceId}
      columnPreferences={displayedPreferences}
      usageByTraceId={usage}
      sort={sort}
      sortableFields={sortableFields}
      onSortChange={onSortChange}
      onFilterByField={onFilterByField}
      onTraceClick={handleTraceClick}
    />
  );
}
