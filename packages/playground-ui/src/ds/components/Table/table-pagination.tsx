import type { ComponentProps } from 'react';
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from '../Pagination/pagination';
import { getPaginationRange } from '../Pagination/pagination-range';
import { cn } from '@/lib/utils';

// Without a total (`hasMore`), the pages run to the current one, plus the next while there are more.
export type TablePaginationProps = Omit<ComponentProps<'nav'>, 'children'> &
  ({ pageCount: number; hasMore?: never } | { hasMore: boolean; pageCount?: never }) & {
    page: number;
    onPageChange: (page: number) => void;
    /** Off only for a short list in a panel, which shows Prev and Next. */
    numbers?: boolean;
    align?: 'center' | 'start';
  };

export function TablePagination({
  page,
  pageCount: total,
  hasMore,
  onPageChange,
  numbers = true,
  align,
  className,
  ...props
}: TablePaginationProps) {
  const pageCount = total ?? page + (hasMore ? 2 : 1);
  if (pageCount <= 1 && page === 0) return null;
  return (
    <Pagination className={cn(align === 'start' && 'justify-start', className)} {...props}>
      <PaginationContent>
        <PaginationItem>
          <PaginationPrevious disabled={page <= 0} onClick={() => onPageChange(page - 1)} />
        </PaginationItem>
        {(numbers ? getPaginationRange(page, pageCount) : []).map(item => {
          if (item.kind === 'ellipsis') {
            return (
              <PaginationItem key={item.key}>
                <PaginationEllipsis />
              </PaginationItem>
            );
          }
          return (
            <PaginationItem key={item.page}>
              <PaginationLink
                aria-label={`Page ${item.page + 1}`}
                isActive={item.page === page}
                onClick={() => onPageChange(item.page)}
              >
                {item.page + 1}
              </PaginationLink>
            </PaginationItem>
          );
        })}
        <PaginationItem>
          <PaginationNext disabled={page >= pageCount - 1} onClick={() => onPageChange(page + 1)} />
        </PaginationItem>
      </PaginationContent>
    </Pagination>
  );
}
