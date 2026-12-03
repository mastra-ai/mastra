import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { ThreadQueryArgs } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { buildThreadQueryWhere } from '../thread-filters';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { TracesListSort } from '@/domains/traces/components/traces-list/traces-list-types';
import { withoutUnrecordedStreamingColumns } from '@/domains/traces/trace-list-columns';
import type { TraceColumnPreferences } from '@/domains/traces/trace-list-columns';

/** What the store's thread queries support, from its capabilities; every flag stays off without them. */
export function resolveThreadsSupport(capabilities: GetObservabilityCapabilitiesResponse | undefined) {
  const flags = capabilities?.capabilities;
  return {
    withTimeToFirstChunk: flags?.traceQueryTimeToFirstChunk ?? false,
    withTimeToFirstToken: flags?.traceQueryTimeToFirstToken ?? false,
  };
}

export type UseThreadsListRequestArgs = {
  /** The list's filters, as `useObservabilityListFilters` keeps them. */
  filters: ObservabilityListFilters;
  /** The store's capabilities. */
  capabilities: GetObservabilityCapabilitiesResponse;
  /** The host's column selection. */
  columns: TraceColumnPreferences;
};

/**
 * The threads list's request and how the list draws it. `query`, `rolling` and `fixedStart` are the
 * arguments of `useThreadsListSource` from `@mastra/react/hooks/traces`.
 */
export type ThreadsListRequest = {
  /** The `queryTraceThreads()` request: threads with trace activity in the window, in start order. */
  query: ThreadQueryArgs;
  /** The window ends at "now" (a preset rather than a custom range): only then can threads still change. */
  rolling: boolean;
  /** The user picked the range (a custom one): with no end, polls and reloads keep its start rather than sliding it. */
  fixedStart: boolean;
  /** Threads run in start order only; the host's sort picks the direction. */
  sort: TracesListSort;
  /** The selected columns the store can fill; the others stay saved for a store that can. */
  displayedColumns: TraceColumnPreferences;
};

/**
 * The threads list's request and display, derived from the filters, the store's capabilities and the
 * selected columns. Pure: the host loads the list with it (`useThreadsListSource(useThreadsListRequest(…))`
 * from `@mastra/react/hooks/traces`) and hands the result's `threads` to `ThreadsExplorer`; the explorer
 * calls it to draw the list.
 */
export function useThreadsListRequest({
  filters,
  capabilities,
  columns,
}: UseThreadsListRequestArgs): ThreadsListRequest {
  const { withTimeToFirstChunk, withTimeToFirstToken } = resolveThreadsSupport(capabilities);
  const { timeRange, tokens, groups, rolling, datePreset } = filters;
  const { direction } = filters.sort;

  const displayedColumns = useMemo(
    () => withoutUnrecordedStreamingColumns(columns, { withTimeToFirstChunk, withTimeToFirstToken }),
    [columns, withTimeToFirstChunk, withTimeToFirstToken],
  );

  // Threads with trace activity in the window, like the traces list for the same chip.
  const query = useMemo<ThreadQueryArgs>(() => {
    const where = buildThreadQueryWhere(tokens, groups, { withTimeToFirstChunk, withTimeToFirstToken });
    return {
      timeRange: { traces: timeRange },
      orderBy: [{ field: 'startedAt', direction }],
      ...(where ? { where } : {}),
    };
  }, [timeRange, direction, tokens, groups, withTimeToFirstChunk, withTimeToFirstToken]);

  return {
    query,
    rolling,
    fixedStart: datePreset === 'custom',
    sort: { field: 'startedAt', direction },
    displayedColumns,
  };
}
