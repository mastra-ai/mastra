import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export type PaginatedListProps = ComponentProps<'div'>;

/**
 * A list or table followed by its `TablePagination`: the one layout for every pager. The list takes the room and
 * scrolls inside it, and the pager stays under it, one spacing step (16px) below its last row or edge.
 */
export function PaginatedList({ className, ...props }: PaginatedListProps) {
  return (
    <div
      data-slot="paginated-list"
      className={cn('flex max-h-full min-h-0 min-w-0 flex-col gap-4 *:min-h-0 *:last:shrink-0', className)}
      {...props}
    />
  );
}
