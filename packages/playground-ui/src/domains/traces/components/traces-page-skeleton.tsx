import { TRACE_COLUMN_CATALOGS } from '../trace-list-columns';
import type { TraceColumnPreferences, TraceColumnScope } from '../trace-list-columns';
import { spanListColumns, threadListColumns, traceListColumns } from './traces-list/trace-list-column-sets';
import { TracesListSkeleton } from './traces-list/traces-list-skeleton';
import { ObservabilityHistogramSkeleton } from '@/domains/observability/components/observability-histogram';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';

const COLUMNS_BY_SCOPE = { traces: traceListColumns, spans: spanListColumns, threads: threadListColumns };
const HISTOGRAM_SUBJECT = { traces: 'Traces', spans: 'Spans', threads: 'Threads' };
const LIST_ID_BY_SCOPE = { traces: 'all-traces', spans: 'all-spans', threads: 'all-threads' };

export type TracesPageSkeletonProps = {
  /** Which list the page shows: its columns, order and name. Defaults to traces. */
  scope?: TraceColumnScope;
  /** The reader's column choice; the scope's defaults when omitted. */
  columnPreferences?: TraceColumnPreferences;
  /** Storage id of the list's column order, so the headers show in the reader's order. */
  listId?: string;
  /** Holds the histogram's place between the toolbar and the list. On for traces and spans, which chart their counts. */
  chart?: boolean;
  /** Announced while loading. */
  label?: string;
};

/**
 * The traces body while the host loads what it needs to draw it (the store's capabilities): the toolbar's
 * time range chip, filter input and columns button, the histogram's place, and the list under its real headers.
 */
export function TracesPageSkeleton({
  scope = 'traces',
  columnPreferences = TRACE_COLUMN_CATALOGS[scope].defaults,
  listId = LIST_ID_BY_SCOPE[scope],
  chart = scope !== 'threads',
  label = `Loading ${scope}`,
}: TracesPageSkeletonProps) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4" data-testid="traces-page-skeleton">
      <div aria-hidden className="flex min-h-control-md flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-64 flex-1 items-center gap-1.5">
          <Skeleton className="h-control-sm w-38 rounded-full" />
          <SkeletonText className="w-24" />
        </div>
        <Skeleton className="size-control-sm rounded-full" />
      </div>
      {chart && <ObservabilityHistogramSkeleton label={`${HISTOGRAM_SUBJECT[scope]} over time`} />}
      <div className="min-h-0 flex-1">
        <TracesListSkeleton listId={listId} columns={COLUMNS_BY_SCOPE[scope](columnPreferences)} label={label} />
      </div>
    </div>
  );
}
