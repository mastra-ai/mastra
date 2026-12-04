import { TRACE_COLUMN_CATALOGS } from '../trace-list-columns';
import type { TraceColumnPreferences, TraceColumnScope } from '../trace-list-columns';
import type { TraceDatePreset } from '../types';
import { ColumnsMenuSkeleton } from './columns-menu';
import { DEFAULT_TRACES_FILTERS } from './traces-explorer/traces-explorer-actions';
import { spanListColumns, threadListColumns, traceListColumns } from './traces-list/trace-list-column-sets';
import { TracesListSkeleton } from './traces-list/traces-list-skeleton';
import { ObservabilityHistogramSkeleton } from '@/domains/observability/components/observability-histogram';
import { ActionRow } from '@/ds/components/ActionRow';
import { FilterBar } from '@/ds/components/FilterBar';
import {
  FILTER_BAR_TIME_RANGE_FIELD,
  FILTER_BAR_TIME_RANGE_ITEM,
} from '@/ds/components/FilterBar/filter-bar-time-range';

const COLUMNS_BY_SCOPE = { traces: traceListColumns, spans: spanListColumns, threads: threadListColumns };
const HISTOGRAM_SUBJECT = { traces: 'Traces', spans: 'Spans', threads: 'Threads' };
const LIST_ID_BY_SCOPE = { traces: 'all-traces', spans: 'all-spans', threads: 'all-threads' };
const FILTER_LABEL = { traces: 'Trace filters', spans: 'Span filters', threads: 'Thread filters' };

const TIME_RANGE_FIELDS = [FILTER_BAR_TIME_RANGE_FIELD];
const TIME_RANGE_VALUE = [FILTER_BAR_TIME_RANGE_ITEM];
const noop = () => {};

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
  /** The time range the page opens on (e.g. restored from the reader's last visit), shown in the toolbar's chip. */
  datePreset?: TraceDatePreset;
  /** The custom range's bounds, when `datePreset` is `custom`. */
  dateFrom?: Date;
  dateTo?: Date;
};

/**
 * The traces body while the host loads what it needs to draw it (the store's capabilities): the real toolbar
 * (time range, filter input and columns button), inert until the explorer takes over, the histogram's place, and
 * the list under its real headers.
 */
export function TracesPageSkeleton({
  scope = 'traces',
  columnPreferences = TRACE_COLUMN_CATALOGS[scope].defaults,
  listId = LIST_ID_BY_SCOPE[scope],
  chart = scope !== 'threads',
  label = `Loading ${scope}`,
  datePreset = DEFAULT_TRACES_FILTERS.datePreset,
  dateFrom,
  dateTo,
}: TracesPageSkeletonProps) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4" data-testid="traces-page-skeleton">
      <ActionRow inert>
        <ActionRow.Start>
          <FilterBar
            fields={TIME_RANGE_FIELDS}
            operators={[]}
            value={TIME_RANGE_VALUE}
            onValueChange={noop}
            aria-label={FILTER_LABEL[scope]}
            className="min-w-64 flex-1"
          >
            <FilterBar.TimeRange preset={datePreset} dateFrom={dateFrom} dateTo={dateTo} disabled />
            <FilterBar.Input placeholder={`Filter ${scope}`} />
          </FilterBar>
        </ActionRow.Start>
        <ActionRow.End>
          <ColumnsMenuSkeleton />
        </ActionRow.End>
      </ActionRow>
      {chart && <ObservabilityHistogramSkeleton label={`${HISTOGRAM_SUBJECT[scope]} over time`} />}
      <div className="min-h-0 flex-1">
        <TracesListSkeleton listId={listId} columns={COLUMNS_BY_SCOPE[scope](columnPreferences)} label={label} />
      </div>
    </div>
  );
}
