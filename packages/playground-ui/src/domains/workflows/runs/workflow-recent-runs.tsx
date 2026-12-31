import { WorkflowRecentRun } from './workflow-recent-run';
import { WorkflowRecentRunInput } from './workflow-recent-run-input';
import { WorkflowRecentRunsCount } from './workflow-recent-runs-count';
import { WorkflowRecentRunsEmpty } from './workflow-recent-runs-empty';
import { WorkflowRecentRunsEndOfList } from './workflow-recent-runs-end-of-list';
import { WorkflowRecentRunsError } from './workflow-recent-runs-error';
import { WorkflowRecentRunsLayout } from './workflow-recent-runs-layout';
import { WorkflowRecentRunsList } from './workflow-recent-runs-list';
import { WorkflowRecentRunsLoadingMore } from './workflow-recent-runs-loading-more';
import { WorkflowRecentRunsSkeleton } from './workflow-recent-runs-skeleton';

/**
 * A workflow's run history. The root lays out the "Recent runs" section; the host fetches the runs and picks what
 * goes in it:
 *
 * ```tsx
 * <WorkflowRecentRuns count={<WorkflowRecentRuns.Count count={runs.length} hasMore={hasNextPage} />}>
 *   <WorkflowRecentRuns.List>
 *     {runs.map(run => <WorkflowRecentRuns.Run key={run.runId} workflowId={workflowId} run={run} />)}
 *     {isFetchingNextPage && <WorkflowRecentRuns.LoadingMore />}
 *     <WorkflowRecentRuns.EndOfList ref={setEndOfListElement} />
 *   </WorkflowRecentRuns.List>
 * </WorkflowRecentRuns>
 * ```
 */
export const WorkflowRecentRuns = Object.assign(WorkflowRecentRunsLayout, {
  Count: WorkflowRecentRunsCount,
  Skeleton: WorkflowRecentRunsSkeleton,
  Error: WorkflowRecentRunsError,
  Empty: WorkflowRecentRunsEmpty,
  List: WorkflowRecentRunsList,
  Run: WorkflowRecentRun,
  RunInput: WorkflowRecentRunInput,
  LoadingMore: WorkflowRecentRunsLoadingMore,
  EndOfList: WorkflowRecentRunsEndOfList,
});

export type { WorkflowRecentRunsProps } from './workflow-recent-runs-layout';
export type { WorkflowRecentRunsCountProps } from './workflow-recent-runs-count';
export type { WorkflowRecentRunProps } from './workflow-recent-run';
export type { WorkflowRecentRunInputProps } from './workflow-recent-run-input';
export type { WorkflowRecentRunsEndOfListProps } from './workflow-recent-runs-end-of-list';
