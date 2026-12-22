import { useWorkflowsList } from './workflows-list-context';
import type { WorkflowsSortKey } from './workflows-sort';
import { DataList } from '@/ds/components/DataList';
import type { DataListAlign } from '@/ds/components/DataList';

export interface WorkflowsListSortHeaderProps {
  sortKey: WorkflowsSortKey;
  align?: DataListAlign;
  children: string;
}

/** A column header that sorts when the host owns the sort, and a plain one otherwise. */
export function WorkflowsListSortHeader({ sortKey, align, children }: WorkflowsListSortHeaderProps) {
  const { sort, onSortChange } = useWorkflowsList();

  if (!onSortChange) return <DataList.TopCell align={align}>{children}</DataList.TopCell>;
  return (
    <DataList.SortableTopCell
      sortKey={sortKey}
      sort={sort?.key === sortKey ? sort.direction : undefined}
      onSortChange={direction => onSortChange(direction, sortKey)}
      align={align}
    >
      {children}
    </DataList.SortableTopCell>
  );
}
