import type { TraceQueryTrace } from '@mastra/core/storage';
import { memo, useMemo } from 'react';
import type { ReactNode } from 'react';
import { toTracesListViewTraces } from '../traces-list-view-adapter';
import type { TracesSort } from './traces-explorer-actions';
import { TracesListContext, useTraceUsageColumns, useTracesConfig } from './traces-explorer-context';
import type { TracesListContextValue } from './traces-explorer-context';
import { resolveTracesSort } from './traces-explorer-support';

type TracesListProviderProps = {
  traces?: TraceQueryTrace[];
  sort: TracesSort;
  onSortChange: (next: TracesSort) => void;
  children: ReactNode;
};

/**
 * Hands the host's traces to the parts, as list rows. Its own memoized component so a list refresh re-renders
 * only list consumers, and a selection change doesn't hand them a fresh value.
 */
export const TracesListProvider = memo(function TracesListProvider({
  traces,
  sort: hostSort,
  onSortChange,
  children,
}: TracesListProviderProps) {
  const { withTimeToFirstChunkSort, withTimeToFirstTokenSort } = useTracesConfig();
  const { displayedPreferences } = useTraceUsageColumns();
  const sort = resolveTracesSort(
    hostSort,
    { withTimeToFirstChunkSort, withTimeToFirstTokenSort },
    displayedPreferences,
  );

  // Memoized for identity: each row keeps its object until the list loads new traces.
  const rows = useMemo(() => traces && toTracesListViewTraces(traces), [traces]);
  const value = useMemo<TracesListContextValue>(() => ({ rows, sort, onSortChange }), [rows, sort, onSortChange]);

  return <TracesListContext.Provider value={value}>{children}</TracesListContext.Provider>;
});
