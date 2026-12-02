import { memo, useMemo } from 'react';
import type { ReactNode } from 'react';
import type { TracesListViewTrace } from '../traces-list/traces-list-types';
import type { TracesSort } from './traces-explorer-actions';
import { TracesListContext, useTraceUsageColumns, useTracesConfig } from './traces-explorer-context';
import type { TracesListContextValue } from './traces-explorer-context';
import { resolveTracesSort } from './traces-explorer-support';

type TracesListProviderProps = {
  rows?: TracesListViewTrace[];
  sort: TracesSort;
  onSortChange: (next: TracesSort) => void;
  children: ReactNode;
};

/**
 * Hands the host's rows to the parts. Its own memoized component so a list refresh re-renders only list
 * consumers, and a selection change doesn't hand them a fresh value.
 */
export const TracesListProvider = memo(function TracesListProvider({
  rows,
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

  const value = useMemo<TracesListContextValue>(() => ({ rows, sort, onSortChange }), [rows, sort, onSortChange]);

  return <TracesListContext.Provider value={value}>{children}</TracesListContext.Provider>;
});
