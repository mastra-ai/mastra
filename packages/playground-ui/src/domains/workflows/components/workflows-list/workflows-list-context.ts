import type { ListWorkflowRunCountsResponse } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { WorkflowsSort, WorkflowsSortKey } from './workflows-sort';
import type { WorkflowTreeRow } from '@/domains/workflows/utils/nested-workflows';
import type { DataListSort, useDataListKeyboard } from '@/ds/components/DataList';

export type WorkflowsListRowProps = ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;

export interface WorkflowsListContextValue {
  /** The rows shown, top to bottom: the workflows matching the search, and the children of the expanded ones. */
  rows: WorkflowTreeRow[];
  /** Whether a search narrows the list. */
  isSearching: boolean;
  runCounts: ListWorkflowRunCountsResponse;
  sort?: WorkflowsSort;
  onSortChange?: (direction: DataListSort, key: WorkflowsSortKey) => void;
  isExpanded: (pathKey: string) => boolean;
  toggleExpanded: (pathKey: string) => void;
  /** Focus and roving-tabindex props for a workflow row. */
  rowPropsFor: (pathKey: string) => WorkflowsListRowProps;
}

export const WorkflowsListContext = createContext<WorkflowsListContextValue | undefined>(undefined);

export function useWorkflowsList(): WorkflowsListContextValue {
  const context = useContext(WorkflowsListContext);
  if (!context) throw new Error('WorkflowsList parts must be rendered inside <WorkflowsList>.');
  return context;
}
