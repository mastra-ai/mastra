import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { SpanRow } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { TraceColumnPreferences } from '../../../traces/trace-list-columns';
import { resolveSpansSupport, useSpansListRequest } from '../../hooks/use-spans-list-request';
import { spanToListRow } from '../../span-list-row';
import type { SpanSelection } from '../../span-selection';
import { SpansExplorerContext } from './spans-explorer-context';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';
import type { TracesListSortField } from '@/domains/traces/components/traces-list/traces-list-types';

export type SpansExplorerRootProps = {
  /** What the store supports. The host loads them (Studio: `useObservabilityCapabilities`) before rendering the explorer. */
  capabilities: GetObservabilityCapabilitiesResponse;
  /** The list's time range, filters and sort, kept by the host (Studio: `useObservabilityListFilters`, in the URL). */
  filters: ObservabilityListFilters<TracesListSortField>;
  /** The visible columns. The host owns them (and their persistence, e.g. `useTraceColumnPreferences`). */
  columns: TraceColumnPreferences;
  onColumnsChange: (next: TraceColumnPreferences) => void;
  /** The open span. The host keeps it (e.g. in the URL) and shows it in its own panel. */
  selection?: SpanSelection;
  onSelectionChange: (selection: SpanSelection | undefined) => void;
  /**
   * The listed spans, loaded by the host for `useSpansListRequest(…).query` (`useSpansListSource` from
   * `@mastra/react/hooks/traces`).
   * `undefined` until its first page arrives: the host fills the list's place with `SpansExplorer.ListSkeleton`.
   */
  spans?: SpanRow[];
  children: ReactNode;
};

/**
 * The spans page as a compound component that never fetches: the root takes the host's state, what the
 * store supports and the listed spans; each part takes its own records; every action goes back to the
 * host through a callback.
 */
export function SpansExplorerRoot({
  capabilities,
  filters,
  columns,
  onColumnsChange,
  selection,
  onSelectionChange,
  spans,
  children,
}: SpansExplorerRootProps) {
  const { sort, sortableFields, displayedColumns } = useSpansListRequest({ filters, capabilities, columns });
  const rows = useMemo(() => spans?.map(spanToListRow), [spans]);

  return (
    <SpansExplorerContext.Provider
      value={{
        support: resolveSpansSupport(capabilities),
        filters,
        rows,
        sort,
        sortableFields,
        displayedColumns,
        columns,
        onColumnsChange,
        selection,
        onSelectionChange,
      }}
    >
      {children}
    </SpansExplorerContext.Provider>
  );
}
