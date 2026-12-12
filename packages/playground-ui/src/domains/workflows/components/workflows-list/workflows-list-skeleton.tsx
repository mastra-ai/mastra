import { WorkflowsListHeader } from './workflows-list-header';
import { WorkflowsListRoot } from './workflows-list-root';
import type { WorkflowsListProps } from './workflows-list-root';
import { DataList } from '@/ds/components/DataList';

export type WorkflowsListSkeletonProps = Pick<WorkflowsListProps, 'sort' | 'onSortChange'>;

const NO_WORKFLOWS = {};
const CENTERED = { align: 'center' } as const;
/** Expand, name and description, then the centered counts. */
const LOADING_COLUMNS = [{}, {}, {}, CENTERED, CENTERED, CENTERED];

/** The list's place while the host loads the workflows: the real header over loading rows. */
export function WorkflowsListSkeleton({ sort, onSortChange }: WorkflowsListSkeletonProps) {
  return (
    <div className="h-full min-h-0">
      <WorkflowsListRoot workflows={NO_WORKFLOWS} sort={sort} onSortChange={onSortChange}>
        <DataList.LoadingHeader>
          <WorkflowsListHeader />
        </DataList.LoadingHeader>
        <DataList.LoadingRows label="Loading workflows" columns={LOADING_COLUMNS} />
      </WorkflowsListRoot>
    </div>
  );
}
