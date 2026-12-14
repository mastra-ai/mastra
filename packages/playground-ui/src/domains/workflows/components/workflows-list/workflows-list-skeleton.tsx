import { WORKFLOWS_LIST_COLUMNS } from './workflows-list-columns';
import { DataListSkeleton } from '@/ds/components/DataList';

/** The list's place while the host loads the workflows: the same columns, skeleton rows. */
export function WorkflowsListSkeleton() {
  return (
    <div role="status" aria-label="Loading workflows" className="h-full min-h-0">
      <DataListSkeleton columns={WORKFLOWS_LIST_COLUMNS} fit="container" />
    </div>
  );
}
