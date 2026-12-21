import type { GetWorkflowResponse, ListWorkflowRunCountsResponse } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { interactiveRowIndexes, visibleWorkflowRows } from './visible-workflow-rows';
import { WORKFLOWS_LIST_COLUMNS } from './workflows-list-columns';
import { WorkflowsListContext } from './workflows-list-context';
import type { WorkflowsListContextValue } from './workflows-list-context';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';

const NO_RUN_COUNTS: ListWorkflowRunCountsResponse = {};

export type WorkflowsListProps = Pick<WorkflowsListContextValue, 'sort' | 'onSortChange'> & {
  /** The workflows the host loaded, by registry key. Nested workflows resolve against them. */
  workflows: Record<string, GetWorkflowResponse>;
  /** Running and suspended runs per workflow key. Without them the count columns stay blank. */
  runCounts?: ListWorkflowRunCountsResponse;
  /** Narrows the list to the workflows whose name or description match. */
  search?: string;
  /** `WorkflowsList.Header`, `WorkflowsList.Rows`, then `WorkflowsList.NoMatch`. */
  children: ReactNode;
};

/** The workflows the host loaded, as a tree whose nested workflows expand in place. It never fetches. */
export function WorkflowsListRoot({
  workflows,
  runCounts = NO_RUN_COUNTS,
  search = '',
  sort,
  onSortChange,
  children,
}: WorkflowsListProps) {
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(new Set());
  const rows = visibleWorkflowRows(workflows, { search, sort, runCounts, expandedPaths });
  const rowIndexes = interactiveRowIndexes(rows);
  const { containerRef, getRowProps } = useDataListKeyboard({ count: rowIndexes.size, global: true });

  const toggleExpanded = (pathKey: string) => {
    setExpandedPaths(previous => {
      const next = new Set(previous);
      if (next.has(pathKey)) {
        next.delete(pathKey);
      } else {
        next.add(pathKey);
      }
      return next;
    });
  };

  return (
    <WorkflowsListContext.Provider
      value={{
        rows,
        isSearching: search !== '',
        runCounts,
        sort,
        onSortChange,
        isExpanded: pathKey => expandedPaths.has(pathKey),
        toggleExpanded,
        rowPropsFor: pathKey => getRowProps(rowIndexes.get(pathKey) ?? -1),
      }}
    >
      <DataList columns={WORKFLOWS_LIST_COLUMNS} fit="container" scrollRef={containerRef}>
        {children}
      </DataList>
    </WorkflowsListContext.Provider>
  );
}
