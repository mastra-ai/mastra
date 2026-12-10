import { SkeletonText } from './skeleton-text';
import { cn } from '@/lib/utils';

/** Rows a loading table or list shows by default: about a page of a typical list, so most grow little or not at all. */
export const LOADING_ROWS = 10;

const COLUMN_WIDTHS = [8, 5, 6, 5.5, 7, 4.5] as const;
const ROW_SCALES = [1, 0.8, 0.92, 0.7, 0.86, 0.76, 0.96] as const;

const barAlignStyles = { start: undefined, center: 'mx-auto', end: 'ml-auto' } as const;

export interface SkeletonCellProps {
  row: number;
  column: number;
  /** Where the column's loaded values sit, so the bar stands in the same place. */
  align?: keyof typeof barAlignStyles;
}

/**
 * The placeholder inside one table or list cell while rows load. `Table` and `DataList` both use it, so every loading
 * row looks the same: a text-height bar, wider or narrower by column and a little uneven down the rows, like the text
 * it stands for. Widths are fixed per cell, so a re-render never moves a bar.
 */
export function SkeletonCell({ row, column, align = 'start' }: SkeletonCellProps) {
  const columnWidth = COLUMN_WIDTHS[column % COLUMN_WIDTHS.length] ?? COLUMN_WIDTHS[0];
  // Offset by column, so the columns don't shrink and grow together.
  const rowScale = ROW_SCALES[(row + column * 3) % ROW_SCALES.length] ?? ROW_SCALES[0];

  return (
    <SkeletonText
      lineClassName="w-full min-w-0"
      // A cap, not a width: the bar fills its cell up to it, so it never widens a column or overflows a narrow one.
      style={{ maxWidth: `${columnWidth * rowScale}rem` }}
      className={cn('w-full', barAlignStyles[align])}
    />
  );
}
