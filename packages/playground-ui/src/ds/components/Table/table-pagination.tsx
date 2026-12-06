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

/**
 * How far the pages go: `pageCount` when the total is known, or `hasMore` when it isn't (a cursor API). Without a
 * total, the numbers run to the page shown, plus the next one while `hasMore`.
 */
type TablePaginationExtent = { pageCount: number; hasMore?: never } | { hasMore: boolean; pageCount?: never };

export type TablePaginationProps = Omit<ComponentProps<'nav'>, 'children'> &
  TablePaginationExtent & {
    page: number;
    onPageChange: (page: number) => void;
    /** Page numbers between Prev and Next. Turn them off only for a short list in a panel or card. */
    numbers?: boolean;
    /** `start` for a pager that sits under a short list in a panel; tables keep it centered. */
    align?: 'center' | 'start';
  };

function knownPageCount(page: number, pageCount: number | undefined, hasMore: boolean | undefined) {
  if (pageCount !== undefined) return pageCount;
  return hasMore ? page + 2 : page + 1;
}

export function TablePagination({
  page,
  pageCount,
  hasMore,
  onPageChange,
  numbers = true,
  align = 'center',
  className,
  ...props
}: TablePaginationProps) {
  const count = knownPageCount(page, pageCount, hasMore);
  return (
    <Pagination className={cn(align === 'start' && 'justify-start', className)} {...props}>
      <PaginationContent>
        <PaginationItem>
          <PaginationPrevious disabled={page <= 0} onClick={() => onPageChange(page - 1)} />
        </PaginationItem>
        {numbers &&
          getPaginationRange(page, count).map(item => {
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
          <PaginationNext disabled={page >= count - 1} onClick={() => onPageChange(page + 1)} />
        </PaginationItem>
      </PaginationContent>
    </Pagination>
  );
}
