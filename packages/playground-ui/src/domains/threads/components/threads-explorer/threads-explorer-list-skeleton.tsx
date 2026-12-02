import { THREADS_LIST_ID, useThreadsExplorer } from './threads-explorer-context';
import { TracesListViewSkeleton } from '@/domains/traces/components/traces-list-view';

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export function ThreadsExplorerListSkeleton() {
  const { displayedColumns } = useThreadsExplorer();
  return (
    <TracesListViewSkeleton
      listId={THREADS_LIST_ID}
      columnPreferences={displayedColumns}
      outcomeColumn={false}
      resource="threads"
    />
  );
}
