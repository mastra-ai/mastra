import { WorkflowsListSortHeader } from './workflows-list-sort-header';
import { DataList } from '@/ds/components/DataList';

/** The column headers. Name, Running, Pending input and Number of steps sort when the host passes `onSortChange`. */
export function WorkflowsListHeader() {
  return (
    <DataList.Top>
      <DataList.TopCell>
        <span className="sr-only">Expand</span>
      </DataList.TopCell>
      <WorkflowsListSortHeader sortKey="name">Name</WorkflowsListSortHeader>
      <DataList.TopCell>Description</DataList.TopCell>
      <WorkflowsListSortHeader sortKey="running" align="center">
        Running
      </WorkflowsListSortHeader>
      <WorkflowsListSortHeader sortKey="suspended" align="center">
        Pending input
      </WorkflowsListSortHeader>
      <WorkflowsListSortHeader sortKey="steps" align="center">
        Number of steps
      </WorkflowsListSortHeader>
    </DataList.Top>
  );
}
