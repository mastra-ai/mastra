import React from 'react';

import { resolveTableAlign, tableAlignClasses } from './table-align';
import type { TableAlign } from './table-align';
import { cn } from '@/lib/utils';

export type TableCellTone = 'ink' | 'muted';

const tableCellToneClasses: Record<TableCellTone, string> = {
  ink: 'text-foreground',
  muted: 'text-muted-foreground',
};

export interface CellProps extends Omit<React.ComponentProps<'td'>, 'align'> {
  align?: TableAlign | React.TdHTMLAttributes<HTMLTableCellElement>['align'];
  tone?: TableCellTone;
  /**
   * A table keeps each cell to one line; `wrap` lets this one's text (a note, a description) run onto
   * more lines, the row growing taller with it. Off by default.
   */
  wrap?: boolean;
  className?: string;
  children: React.ReactNode;
}

// Cells carry the table's body role, so a bare value (a number, a status) needs no `Txt`.
const cellClass = cn(
  'h-9 border-transparent bg-row bg-clip-padding px-2 py-1 align-middle text-body-sm whitespace-nowrap first:pl-3 last:pr-3',
  'group-data-column-dividers/table:border-l group-data-column-dividers/table:px-3',
);

export const Cell = ({ className, children, tone = 'ink', align, wrap = false, ...props }: CellProps) => (
  <td
    data-slot="table-cell"
    className={cn(
      cellClass,
      wrap && 'whitespace-normal',
      tableAlignClasses[resolveTableAlign(align)],
      tableCellToneClasses[tone],
      className,
    )}
    {...props}
  >
    {children}
  </td>
);
