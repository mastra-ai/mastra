import {
  FilterBar,
  FILTER_BAR_TIME_RANGE_FIELD,
  FILTER_BAR_TIME_RANGE_FIELD_ID,
  FILTER_BAR_TIME_RANGE_ITEM,
} from '@mastra/playground-ui/components/FilterBar';
import type { FilterBarField, FilterBarItem } from '@mastra/playground-ui/components/FilterBar';
import { MetricsTimeRangeChip } from '@mastra/playground-ui/domains/metrics/components/metrics-time-range-chip';
import { useMetrics } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics';
import { traceRetentionMinDate } from '@mastra/playground-ui/domains/metrics/lib/aggregate-gates';
import {
  filterBarItemsToMetricsTokens,
  METRICS_FILTER_BAR_OPERATORS,
  metricsTokensToFilterBarItems,
} from '@mastra/playground-ui/domains/metrics/metrics-filters';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';

const isTimeRangeItem = (item: FilterBarItem) => item.fieldId === FILTER_BAR_TIME_RANGE_FIELD_ID;

/** Typeahead filter bar for the metrics dashboard: the time range, then one chip per dimension. */
export function MetricsFilterBar({ fields }: { fields: FilterBarField[] }) {
  const { filterTokens, setFilterTokens } = useMetrics();
  // Custom ranges can't start before the trace store's retention.
  const minDate = traceRetentionMinDate(useObservabilityCapabilities().data);

  // The time range is a synthetic, always-present item, as on Traces. Its state lives in the
  // date params, so it never round-trips through the filter tokens.
  const value = [FILTER_BAR_TIME_RANGE_ITEM, ...metricsTokensToFilterBarItems(filterTokens)];

  return (
    <FilterBar
      fields={[FILTER_BAR_TIME_RANGE_FIELD, ...fields]}
      operators={METRICS_FILTER_BAR_OPERATORS}
      value={value}
      onValueChange={(items: FilterBarItem[]) =>
        setFilterTokens(filterBarItemsToMetricsTokens(items.filter(item => !isTimeRangeItem(item))))
      }
      // Items are rebuilt from URL tokens with `id: fieldId`; keep the draft on the same id so the chip survives.
      createItemId={fieldId => fieldId}
      aria-label="Metrics filters"
      className="min-w-64 flex-1"
    >
      <FilterBar.Chips
        renderChip={item =>
          isTimeRangeItem(item) ? <MetricsTimeRangeChip minDate={minDate} /> : <FilterBar.Chip item={item} />
        }
      />
      <FilterBar.Input placeholder="Filter metrics" />
    </FilterBar>
  );
}
