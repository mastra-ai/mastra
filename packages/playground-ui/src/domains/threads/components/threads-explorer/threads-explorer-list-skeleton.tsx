import { useThreadsExplorer } from './threads-explorer-context';
import { ThreadsExplorerListHeader } from './threads-explorer-list-header';
import { THREADS_LIST_ID } from './threads-explorer-list-id';
import { threadListColumns } from '@/domains/traces/components/traces-list/trace-list-column-sets';
import { TracesListSkeleton } from '@/domains/traces/components/traces-list/traces-list-skeleton';

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export function ThreadsExplorerListSkeleton() {
  const { displayedColumns } = useThreadsExplorer();
  return (
    <TracesListSkeleton
      listId={THREADS_LIST_ID}
      columns={threadListColumns(displayedColumns)}
      label="Loading threads"
      header={<ThreadsExplorerListHeader />}
    />
  );
}
