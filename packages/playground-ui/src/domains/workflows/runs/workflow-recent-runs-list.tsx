import type { ReactNode } from 'react';

import { ThreadList, ThreadListItems } from '@/ds/components/ThreadList';

export interface WorkflowRecentRunsListProps {
  /** One `WorkflowRecentRuns.Run` per run, then the list's end: `LoadingMore` and `EndOfList`. */
  children: ReactNode;
}

export function WorkflowRecentRunsList({ children }: WorkflowRecentRunsListProps) {
  return (
    <ThreadList aria-label="Workflow runs" embedded>
      <ThreadListItems>{children}</ThreadListItems>
    </ThreadList>
  );
}
