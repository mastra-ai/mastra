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

/**
 * How far the pages go: `pageCount` when the total is known (Prev, page numbers, Next), or `hasMore`
 * when it isn't, such as a cursor API (Prev and Next only).
 */
type TablePaginationExtent = { pageCount: number; hasMore?: never } | { hasMore: boolean; pageCount?: never };

export type TablePaginationProps = Omit<ComponentProps<'nav'>, 'children'> &
  TablePaginationExtent & {
    page: number;
    onPageChange: (page: number) => void;
  };

export function TablePagination({ page, pageCount, hasMore, onPageChange, ...props }: TablePaginationProps) {
  const isLast = pageCount === undefined ? !hasMore : page >= pageCount - 1;
  return (
    <Pagination {...props}>
      <PaginationContent>
        <PaginationItem>
          <PaginationPrevious disabled={page <= 0} onClick={() => onPageChange(page - 1)} />
        </PaginationItem>
        {pageCount !== undefined &&
          getPaginationRange(page, pageCount).map(item => {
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
          <PaginationNext disabled={isLast} onClick={() => onPageChange(page + 1)} />
        </PaginationItem>
      </PaginationContent>
    </Pagination>
  );
}
