import { useWorkflowsList } from './workflows-list-context';
import { WorkflowsListUnregisteredRow } from './workflows-list-unregistered-row';
import { WorkflowsListWorkflowRow } from './workflows-list-workflow-row';

/** The rows: every workflow matching the search, each followed by the children of the expanded ones. */
export function WorkflowsListRows() {
  const { rows } = useWorkflowsList();

  return rows.map(row =>
    row.kind === 'unregistered' ? (
      <WorkflowsListUnregisteredRow key={`workflow-${row.pathKey}`} row={row} />
    ) : (
      <WorkflowsListWorkflowRow key={`workflow-${row.pathKey}`} row={row} />
    ),
  );
}
