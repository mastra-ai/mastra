import type { ReactNode } from 'react';
import { useThreadsExplorer } from './threads-explorer-context';
import { THREADS_LIST_ID } from './threads-explorer-list-id';
import { threadListColumns } from '@/domains/traces/components/traces-list/trace-list-column-sets';
import { TracesListRoot } from '@/domains/traces/components/traces-list/traces-list-root';

export type ThreadsExplorerListProps = {
  /**
   * The list's parts: `ThreadsExplorer.ListHeader`, `ThreadsExplorer.ListEmpty`, `ThreadsExplorer.ListRows`, then
   * the paging footer (`ThreadsExplorer.LoadMore` while the host has another page, `ThreadsExplorer.LoadingMore`
   * while it loads it).
   */
  children: ReactNode;
};

/** The listed threads, in the explorer's columns. Renders nothing until the host has threads. */
export function ThreadsExplorerList({ children }: ThreadsExplorerListProps) {
  const { rows, displayedColumns } = useThreadsExplorer();
  if (!rows) return null;
  return (
    <TracesListRoot rows={rows} columns={threadListColumns(displayedColumns)} listId={THREADS_LIST_ID}>
      {children}
    </TracesListRoot>
  );
}
