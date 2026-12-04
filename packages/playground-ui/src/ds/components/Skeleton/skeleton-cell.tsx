import { SkeletonText } from './skeleton-text';
import { cn } from '@/lib/utils';

/** Rows a loading table or list shows by default: about a page of a typical list, so most grow little or not at all. */
export const LOADING_ROWS = 10;

// Caps, not widths: the bar fills its cell up to the cap, so it never sets a column's width or overflows a narrow one.
const CELL_WIDTHS = ['max-w-24', 'max-w-16', 'max-w-20', 'max-w-28', 'max-w-14'] as const;

export interface SkeletonCellProps {
  row: number;
  column: number;
  className?: string;
}

/**
 * The placeholder inside one table or list cell while rows load. `Table` and `DataList` both use it, so every loading
 * row looks the same: a text-height bar, one width per column, so the loading rows read as the table's columns.
 * `row` is kept for callers; the width doesn't depend on it.
 */
export function SkeletonCell({ column, className }: SkeletonCellProps) {
  return (
    <SkeletonText
      lineClassName="min-w-0"
      className={cn('w-full', CELL_WIDTHS[(column * 2) % CELL_WIDTHS.length], className)}
    />
  );
}
