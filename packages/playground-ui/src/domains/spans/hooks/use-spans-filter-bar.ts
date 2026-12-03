import { useCallback, useMemo } from 'react';
import {
  filterBarExpressionToTraceFilters,
  traceFiltersToFilterBarExpression,
  traceTokensToFilterBarItems,
} from '../../traces/trace-filters';
import type { TraceFilterGroup, TraceFilterToken } from '../../traces/trace-query-filters';
import type { TraceDatePreset } from '../../traces/types';
import { isFilterBarGroup } from '@/ds/components/FilterBar';
import type { FilterBarExpression, FilterBarItem } from '@/ds/components/FilterBar';
import {
  FILTER_BAR_TIME_RANGE_FIELD_ID,
  FILTER_BAR_TIME_RANGE_ITEM,
} from '@/ds/components/FilterBar/filter-bar-time-range';

/** The time range presets the spans filter bar offers. */
export const SPAN_TIME_RANGE_PRESETS: readonly TraceDatePreset[] = [
  'last-24h',
  'last-3d',
  'last-7d',
  'last-14d',
  'last-30d',
  'custom',
];

export type UseSpansFilterBarOptions = {
  tokens: TraceFilterToken[];
  groups: TraceFilterGroup[];
  onFiltersChange: (tokens: TraceFilterToken[], groups: TraceFilterGroup[]) => void;
};

/**
 * The span filters as a filter bar value, and the handlers that write bar edits back.
 * The time range is a synthetic, always-present item; it never round-trips to tokens.
 */
export function useSpansFilterBar({ tokens, groups, onFiltersChange }: UseSpansFilterBarOptions): {
  filterBarValue: FilterBarExpression;
  onFilterBarChange: (expression: FilterBarExpression) => void;
  /** Replaces any filter on `fieldId` with `is value`, e.g. from a list cell. */
  onFilterByField: (fieldId: string, value: string) => void;
} {
  const items = useMemo(() => traceTokensToFilterBarItems(tokens), [tokens]);

  const filterBarValue = useMemo<FilterBarExpression>(() => {
    const groupsExpression = traceFiltersToFilterBarExpression([], groups);
    return {
      ...groupsExpression,
      nodes: [FILTER_BAR_TIME_RANGE_ITEM, ...items, ...groupsExpression.nodes],
    };
  }, [items, groups]);

  const onFilterBarChange = useCallback(
    (expression: FilterBarExpression) => {
      const next = filterBarExpressionToTraceFilters({
        ...expression,
        nodes: expression.nodes.filter(
          node => isFilterBarGroup(node) || node.fieldId !== FILTER_BAR_TIME_RANGE_FIELD_ID,
        ),
      });
      onFiltersChange(next.tokens, next.groups);
    },
    [onFiltersChange],
  );

  const onFilterByField = useCallback(
    (fieldId: string, value: string) => {
      const withoutField = items.filter(item => item.fieldId !== fieldId);
      const item: FilterBarItem = { id: `${fieldId}:${value}`, fieldId, operatorId: 'is', value };
      const groupNodes = filterBarValue.nodes.filter(isFilterBarGroup);
      onFilterBarChange({
        ...filterBarValue,
        nodes: [...withoutField, item, ...groupNodes],
      });
    },
    [items, filterBarValue, onFilterBarChange],
  );

  return { filterBarValue, onFilterBarChange, onFilterByField };
}
