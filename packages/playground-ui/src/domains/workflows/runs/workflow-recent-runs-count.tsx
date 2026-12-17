import { Txt } from '@/ds/components/Txt';

export interface WorkflowRecentRunsCountProps {
  count: number;
  /** More runs exist past the loaded ones. */
  hasMore?: boolean;
}

export function WorkflowRecentRunsCount({ count, hasMore = false }: WorkflowRecentRunsCountProps) {
  return (
    <Txt as="span" variant="meta" tone="muted">
      {count}
      {hasMore ? '+' : ''}
    </Txt>
  );
}
