import { SkeletonText } from './skeleton-text';
import { cn } from '@/lib/utils';

/** Rows a loading table or list shows by default: about a page of a typical list, so most grow little or not at all. */
export const LOADING_ROWS = 10;

const CELL_WIDTHS = ['w-24', 'w-16', 'w-20', 'w-28', 'w-14'] as const;

export interface SkeletonCellProps {
  row: number;
  column: number;
  className?: string;
}

/**
 * The placeholder inside one table or list cell while rows load. `Table` and `DataList` both use it, so every loading
 * row looks the same: a text-height bar whose width varies by position so rows don't read as stripes.
 */
export function SkeletonCell({ row, column, className }: SkeletonCellProps) {
  return <SkeletonText className={cn('max-w-full', CELL_WIDTHS[(row + column * 2) % CELL_WIDTHS.length], className)} />;
}
