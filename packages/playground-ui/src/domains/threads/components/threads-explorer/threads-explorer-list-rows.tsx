import { useThreadsExplorer } from './threads-explorer-context';
import { TracesListRows } from '@/domains/traces/components/traces-list/traces-list-rows';
import type { TracesListViewTrace } from '@/domains/traces/components/traces-list/traces-list-types';

/** The listed threads, with the open one featured. Clicking a row asks the host to open its thread. */
export function ThreadsExplorerListRows() {
  const { selectedThreadId, onSelectedThreadChange } = useThreadsExplorer();
  // The host's drawer is modal, so the list behind it cannot be clicked while a thread is open.
  const openThread = (row: TracesListViewTrace) => {
    if (row.threadId) onSelectedThreadChange(row.threadId);
  };
  return <TracesListRows isFeatured={row => row.threadId === selectedThreadId} onRowClick={openThread} />;
}
