import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { TraceQueryScalarPredicate } from '@mastra/core/storage';
import type { SpanQueryArgs } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { buildSpanQueryWhere } from '../span-filters';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { TracesListSort, TracesListSortField } from '@/domains/traces/components/traces-list/traces-list-types';
import { hasTraceColumn, withoutUnrecordedStreamingColumns } from '@/domains/traces/trace-list-columns';
import type { TraceColumnPreferences } from '@/domains/traces/trace-list-columns';

/** What the store's span queries support, from its capabilities; every flag stays off without them. */
export function resolveSpansSupport(capabilities: GetObservabilityCapabilitiesResponse | undefined) {
  const flags = capabilities?.capabilities;
  return {
    withTokenSearch: !!(flags?.spanQueryTokenSearch && flags.spanAggregateTokenSearch),
    withContextFields: flags?.spanQueryContextFields ?? false,
    withTimeToFirstChunk: flags?.traceQueryTimeToFirstChunk ?? false,
    withTimeToFirstChunkSort: flags?.traceQueryTimeToFirstChunkSort ?? false,
    withTimeToFirstToken: flags?.traceQueryTimeToFirstToken ?? false,
    withTimeToFirstTokenSort: flags?.traceQueryTimeToFirstTokenSort ?? false,
    withOutcomeFields: flags?.spanQueryOutcomeFields ?? false,
    withModelFields: flags?.spanQueryModelFields ?? false,
  };
}

export type SpansSupport = ReturnType<typeof resolveSpansSupport>;

const NEWEST_FIRST: TracesListSort = { field: 'startedAt', direction: 'desc' };

export type UseSpansListRequestArgs = {
  /** The list's filters, as `useObservabilityListFilters` keeps them. */
  filters: ObservabilityListFilters<TracesListSortField>;
  /** The store's capabilities. */
  capabilities: GetObservabilityCapabilitiesResponse;
  /** The host's column selection. */
  columns: TraceColumnPreferences;
};

/** The spans list's request and how the list draws it. */
export type SpansListRequest = {
  /** The `querySpans()` request for the filters, window and order. */
  query: SpanQueryArgs;
  /** The filter predicate, shared with the histogram's aggregate. */
  where?: TraceQueryScalarPredicate;
  /** The order the list runs: the host's sort, unless the store can't run it or its column is hidden. */
  sort: TracesListSort;
  sortableFields: TracesListSortField[];
  /** The selected columns the store can fill; the others stay saved for a store that can. */
  displayedColumns: TraceColumnPreferences;
};

/**
 * The spans list's request and display, derived from the filters, the store's capabilities and the
 * selected columns. Pure: the host calls it to load the list, the explorer to draw it.
 */
export function useSpansListRequest({ filters, capabilities, columns }: UseSpansListRequestArgs): SpansListRequest {
  const support = resolveSpansSupport(capabilities);
  const {
    withTokenSearch,
    withContextFields,
    withTimeToFirstChunk,
    withTimeToFirstChunkSort,
    withTimeToFirstToken,
    withTimeToFirstTokenSort,
    withOutcomeFields,
    withModelFields,
  } = support;
  const { timeRange, tokens, groups } = filters;

  const displayedColumns = useMemo(
    () => withoutUnrecordedStreamingColumns(columns, { withTimeToFirstChunk, withTimeToFirstToken }),
    [columns, withTimeToFirstChunk, withTimeToFirstToken],
  );

  const sortableFields = useMemo(() => {
    const fields: TracesListSortField[] = ['startedAt'];
    if (withTimeToFirstChunk && withTimeToFirstChunkSort && hasTraceColumn(displayedColumns, 'timeToFirstChunk')) {
      fields.push('timeToFirstChunkMs');
    }
    if (withTimeToFirstToken && withTimeToFirstTokenSort && hasTraceColumn(displayedColumns, 'timeToFirstToken')) {
      fields.push('timeToFirstTokenMs');
    }
    return fields;
  }, [
    withTimeToFirstChunk,
    withTimeToFirstChunkSort,
    withTimeToFirstToken,
    withTimeToFirstTokenSort,
    displayedColumns,
  ]);

  // A URL sort the store can't run, or on a hidden column, lists newest first without rewriting the URL.
  const sort = sortableFields.includes(filters.sort.field) ? filters.sort : NEWEST_FIRST;
  const { field: sortField, direction: sortDirection } = sort;

  const where = useMemo(
    () =>
      buildSpanQueryWhere(tokens, groups, {
        withTokenSearch,
        withContextFields,
        withOutcomeFields,
        withModelFields,
        withTimeToFirstChunk,
        withTimeToFirstToken,
      }),
    [
      tokens,
      groups,
      withTokenSearch,
      withContextFields,
      withOutcomeFields,
      withModelFields,
      withTimeToFirstChunk,
      withTimeToFirstToken,
    ],
  );
  const query = useMemo<SpanQueryArgs>(
    () => ({ timeRange, orderBy: [{ field: sortField, direction: sortDirection }], where }),
    [timeRange, sortField, sortDirection, where],
  );

  return { query, where, sort, sortableFields, displayedColumns };
}
