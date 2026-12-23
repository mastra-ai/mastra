import { useWorkflowsList } from './workflows-list-context';
import { DataList } from '@/ds/components/DataList';

/** Says the search matched no workflow. It shows only while a search leaves the list empty. */
export function WorkflowsListNoMatch() {
  const { rows, isSearching } = useWorkflowsList();

  if (!isSearching || rows.length > 0) return null;
  return <DataList.NoMatch message="No Workflows match your search" />;
}
