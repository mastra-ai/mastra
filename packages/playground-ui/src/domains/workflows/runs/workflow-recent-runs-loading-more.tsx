import { LoadingMore } from '@/ds/components/LoadingMore';

/** The next page of runs is on its way. */
export function WorkflowRecentRunsLoadingMore() {
  return (
    <li>
      <LoadingMore label="Loading more runs" />
    </li>
  );
}
