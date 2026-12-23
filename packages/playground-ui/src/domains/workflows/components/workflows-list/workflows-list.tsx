import { WorkflowsListHeader } from './workflows-list-header';
import { WorkflowsListNoMatch } from './workflows-list-no-match';
import { WorkflowsListRoot } from './workflows-list-root';
import { WorkflowsListRows } from './workflows-list-rows';
import { WorkflowsListSkeleton } from './workflows-list-skeleton';

/**
 * The workflows list as a compound component that never fetches and takes no loading flag. The host loads the
 * workflows (`useWorkflows`) and their run counts (`useWorkflowsRunCounts`), and picks each state's part.
 *
 * @example
 * if (isPending) return <WorkflowsList.Skeleton />;
 *
 * <WorkflowsList workflows={workflows} runCounts={runCounts} search={search} sort={sort} onSortChange={onSortChange}>
 *   <WorkflowsList.Header />
 *   <WorkflowsList.Rows />
 *   <WorkflowsList.NoMatch />
 * </WorkflowsList>
 */
export const WorkflowsList = Object.assign(WorkflowsListRoot, {
  Header: WorkflowsListHeader,
  Rows: WorkflowsListRows,
  NoMatch: WorkflowsListNoMatch,
  Skeleton: WorkflowsListSkeleton,
});

export { useWorkflowsList } from './workflows-list-context';
export type { WorkflowsListContextValue } from './workflows-list-context';
export type { WorkflowsListProps } from './workflows-list-root';
