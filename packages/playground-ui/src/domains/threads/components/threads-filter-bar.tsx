import { DEFAULT_TRACES_FILTERS } from '../../traces/components/traces-explorer/traces-explorer-actions';
import { TRACE_FILTER_BAR_OPERATORS } from '../../traces/trace-filters';
import type { TraceFilterGroup, TraceFilterToken } from '../../traces/trace-query-filters';
import type { TraceDatePreset } from '../../traces/types';
import { THREAD_TIME_RANGE_PRESETS, useThreadsFilterBar } from '../hooks/use-threads-filter-bar';
import { FilterBar } from '@/ds/components/FilterBar';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { FILTER_BAR_TIME_RANGE_FIELD_ID } from '@/ds/components/FilterBar/filter-bar-time-range';

// Items are rebuilt from tokens with `id: fieldId` (traceTokensToFilterBarItems); give the
// draft that id so the chip survives the round trip without remounting.
const createItemId = (fieldId: string) => fieldId;

export type ThreadsFilterBarProps = {
  /** The fields the bar offers, with their suggestions (Studio: `useThreadsFilterBarFields`). */
  fields: FilterBarField[];
  datePreset: TraceDatePreset;
  dateFrom?: Date;
  dateTo?: Date;
  /** Earliest date the custom range picker allows. */
  minDate?: Date;
  tokens: TraceFilterToken[];
  groups: TraceFilterGroup[];
  onDatePresetChange: (preset: TraceDatePreset) => void;
  onDateChange: (value: Date | undefined, type: 'from' | 'to') => void;
  onDateRangeChange: (from: Date | undefined, to: Date | undefined) => void;
  onFiltersChange: (tokens: TraceFilterToken[], groups: TraceFilterGroup[]) => void;
  /** Holds the time range, e.g. while the host loads the first page for the current one. */
  timeRangeDisabled?: boolean;
};

/** The threads filter bar: the time range plus the fields `queryTraceThreads()` accepts. */
export function ThreadsFilterBar({
  fields,
  datePreset,
  dateFrom,
  dateTo,
  minDate,
  tokens,
  groups,
  onDatePresetChange,
  onDateChange,
  onDateRangeChange,
  onFiltersChange,
  timeRangeDisabled,
}: ThreadsFilterBarProps) {
  const { filterBarValue, onFilterBarChange } = useThreadsFilterBar({ tokens, groups, onFiltersChange });

  return (
    <FilterBar
      fields={fields}
      operators={TRACE_FILTER_BAR_OPERATORS}
      value={filterBarValue}
      onValueChange={onFilterBarChange}
      createItemId={createItemId}
      maxDepth={3}
      aria-label="Thread filters"
      className="min-w-64 flex-1"
    >
      <FilterBar.Chips
        renderChip={item =>
          item.fieldId === FILTER_BAR_TIME_RANGE_FIELD_ID ? (
            <FilterBar.TimeRange
              preset={datePreset}
              onPresetChange={onDatePresetChange}
              dateFrom={dateFrom}
              dateTo={dateTo}
              minDate={minDate}
              onDateChange={onDateChange}
              onDateRangeChange={onDateRangeChange}
              disabled={timeRangeDisabled}
              presets={THREAD_TIME_RANGE_PRESETS}
              defaultPreset={DEFAULT_TRACES_FILTERS.datePreset}
            />
          ) : (
            <FilterBar.Chip item={item} />
          )
        }
      />
      <FilterBar.Input placeholder="Filter threads" />
    </FilterBar>
  );
}
