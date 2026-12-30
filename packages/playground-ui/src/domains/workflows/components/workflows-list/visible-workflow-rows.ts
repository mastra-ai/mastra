import type { GetWorkflowResponse, ListWorkflowRunCountsResponse } from '@mastra/client-js';
import { sortWorkflows } from './workflows-sort';
import type { WorkflowsSort } from './workflows-sort';
import { flattenWorkflowTree } from '@/domains/workflows/utils/nested-workflows';
import type { WorkflowTreeRow } from '@/domains/workflows/utils/nested-workflows';
import { filterBySearch } from '@/lib/search/search-score';

export interface VisibleWorkflowRowsOptions {
  search: string;
  sort?: WorkflowsSort;
  runCounts: ListWorkflowRunCountsResponse;
  expandedPaths: ReadonlySet<string>;
}

/**
 * The rows the list shows, top to bottom: the workflows matching the search, sorted, each followed by the children
 * of the expanded ones. Sort applies to root workflows only; nested rows keep their tree order.
 */
export function visibleWorkflowRows(
  workflows: Record<string, GetWorkflowResponse>,
  { search, sort, runCounts, expandedPaths }: VisibleWorkflowRowsOptions,
): WorkflowTreeRow[] {
  const entries = Object.entries(workflows).map(([key, workflow]) => ({ ...workflow, id: key }));
  const matching = filterBySearch(
    entries,
    search,
    workflow => workflow.name ?? workflow.id,
    workflow => (workflow.description ? [workflow.description] : []),
  );
  return flattenWorkflowTree(sortWorkflows(matching, sort, runCounts), workflows, expandedPaths);
}

/** Each workflow row's place among the rows keyboard navigation visits: unregistered rows are not interactive. */
export function interactiveRowIndexes(rows: WorkflowTreeRow[]): Map<string, number> {
  const indexes = new Map<string, number>();
  for (const row of rows) {
    if (row.kind === 'workflow') indexes.set(row.pathKey, indexes.size);
  }
  return indexes;
}
