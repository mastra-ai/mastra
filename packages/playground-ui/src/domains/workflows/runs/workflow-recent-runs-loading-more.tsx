import { Spinner } from '@/ds/components/Spinner';
import { Icon } from '@/ds/icons/Icon';

/** The next page of runs is on its way. */
export function WorkflowRecentRunsLoadingMore() {
  return (
    <li className="flex items-center justify-center py-2">
      <Icon>
        <Spinner />
      </Icon>
    </li>
  );
}
