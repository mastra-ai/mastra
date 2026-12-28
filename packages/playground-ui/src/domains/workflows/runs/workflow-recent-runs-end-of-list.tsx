import type { Ref } from 'react';

export interface WorkflowRecentRunsEndOfListProps {
  /** Receives the list's last element: a host loads the next page once it scrolls into view. */
  ref: Ref<HTMLDivElement>;
}

export function WorkflowRecentRunsEndOfList({ ref }: WorkflowRecentRunsEndOfListProps) {
  return (
    <li>
      <div ref={ref} />
    </li>
  );
}
