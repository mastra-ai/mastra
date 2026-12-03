import type { ReactNode } from 'react';
import { traceListColumns } from '../traces-list/trace-list-column-sets';
import { TracesListRoot } from '../traces-list/traces-list-root';
import { useTraceUsageColumns, useTracesConfig, useTracesList } from './traces-explorer-context';

export type TracesExplorerListProps = {
  /**
   * The list's parts: `TracesExplorer.ListHeader`, `TracesExplorer.ListEmpty`, `TracesExplorer.ListRows`, then
   * the paging footer (`TracesExplorer.LoadMore` while the host has another page, `TracesExplorer.LoadingMore`
   * while it loads it).
   */
  children: ReactNode;
};

/** The listed traces, in the explorer's columns. Renders nothing until the host has rows. */
export function TracesExplorerList({ children }: TracesExplorerListProps) {
  const { listId } = useTracesConfig();
  const { rows } = useTracesList();
  const { displayedPreferences } = useTraceUsageColumns();
  if (!rows) return null;
  return (
    <TracesListRoot rows={rows} columns={traceListColumns(displayedPreferences)} listId={listId}>
      {children}
    </TracesListRoot>
  );
}
