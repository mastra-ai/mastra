import type { ReactNode } from 'react';

import { ThreadList, ThreadListEmpty } from '@/ds/components/ThreadList';

/** A runs list that holds a message instead of runs. */
export function WorkflowRecentRunsMessage({ children }: { children: ReactNode }) {
  return (
    <ThreadList aria-label="Workflow runs" embedded>
      <ThreadListEmpty>{children}</ThreadListEmpty>
    </ThreadList>
  );
}
