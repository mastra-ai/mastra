import type { ReactNode } from 'react';
import type { TraceColumnPreferences, TraceCustomColumn, TraceUsageSummary } from '../../trace-list-columns';
import { DEFAULT_TRACE_COLUMN_PREFERENCES } from '../../trace-list-columns';
import { TracesList, spanListColumns, threadListColumns, traceListColumns } from '../traces-list';
import type { TracesListErrorRow, TracesListSort, TracesListSortField, TracesListViewTrace } from '../traces-list';

export type ComposedTracesListProps = {
  traces: TracesListViewTrace[];
  onTraceClick: (row: TracesListViewTrace) => void;
  columnPreferences?: TraceColumnPreferences;
  /** Which builder picks the columns, as each explorer does. */
  kind?: 'traces' | 'spans' | 'threads';
  sort?: TracesListSort;
  sortableFields?: readonly TracesListSortField[];
  onSortChange?: (sort: TracesListSort) => void;
  onFilterByField?: (field: TraceCustomColumn, value: string) => void;
  filtersApplied?: boolean;
  featuredTraceId?: string;
  featuredSpanId?: string;
  usageByTraceId?: ReadonlyMap<string, TraceUsageSummary>;
  errorDetails?: (row: TracesListErrorRow) => ReactNode;
  footer?: ReactNode;
};

const COLUMN_SETS = { traces: traceListColumns, spans: spanListColumns, threads: threadListColumns };

/** The list composed from its parts the way a host composes it, so each spec can vary one input. */
export function ComposedTracesList({
  traces,
  onTraceClick,
  columnPreferences = DEFAULT_TRACE_COLUMN_PREFERENCES,
  kind = 'traces',
  sort,
  sortableFields,
  onSortChange,
  onFilterByField,
  filtersApplied,
  featuredTraceId,
  featuredSpanId,
  usageByTraceId,
  errorDetails,
  footer,
}: ComposedTracesListProps) {
  const isFeatured = (row: TracesListViewTrace) =>
    row.traceId === featuredTraceId && (!featuredSpanId || row.spanId === featuredSpanId);
  return (
    <TracesList rows={traces} columns={COLUMN_SETS[kind](columnPreferences)} listId={`all-${kind}`}>
      <TracesList.Header
        sort={sort}
        sortableFields={sortableFields}
        onSortChange={onSortChange}
        onFilterByField={onFilterByField}
      />
      <TracesList.Empty message={filtersApplied ? `No ${kind} found for applied filters` : `No ${kind} found yet`} />
      <TracesList.Rows
        isFeatured={isFeatured}
        onRowClick={onTraceClick}
        usage={usageByTraceId}
        errorDetails={errorDetails}
      />
      {footer}
    </TracesList>
  );
}
