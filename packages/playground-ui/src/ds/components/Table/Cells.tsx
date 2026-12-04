import React from 'react';

import { Icon } from '../../icons/Icon';
import { Txt } from '../Txt';
import { resolveTableAlign, tableAlignClasses, toNativeAlign } from './table-align';
import type { TableAlign } from './table-align';
import { useTableVariant } from './table-context';
import { cn } from '@/lib/utils';
import { formatDate } from '@/utils/date-format';

export type TableCellTone = 'ink' | 'muted';

const tableCellToneClasses: Record<TableCellTone, string> = {
  ink: 'text-foreground',
  muted: 'text-muted-foreground',
};

export interface CellProps extends Omit<React.ComponentProps<'td'>, 'align'> {
  align?: TableAlign | React.TdHTMLAttributes<HTMLTableCellElement>['align'];
  tone?: TableCellTone;
  /**
   * An `inset` table keeps each cell to one line; `wrap` lets this one's text (a note, a description) run onto
   * more lines, the row growing taller with it. Off by default.
   */
  wrap?: boolean;
  className?: string;
  children: React.ReactNode;
}

// Cells carry the table's body role, so a bare value (a number, a status) reads at the size of `TxtCell`.
const insetCellClass = cn(
  'h-9 border-transparent bg-row bg-clip-padding px-2 py-1 align-middle text-body-sm whitespace-nowrap first:pl-3 last:pr-3',
  'group-data-column-dividers/table:border-l group-data-column-dividers/table:px-3',
);

export const Cell = ({ className, children, tone = 'ink', align, wrap = false, ...props }: CellProps) => {
  const variant = useTableVariant();
  if (variant === 'inset') {
    return (
      <td
        data-slot="table-cell"
        className={cn(
          insetCellClass,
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
  }
  return (
    <td
      className={cn(tableCellToneClasses[tone], 'text-body-sm first:pl-3 last:pr-3', className)}
      {...props}
      align={toNativeAlign(align)}
    >
      <div className={cn('flex size-full shrink-0 items-center')}>{children}</div>
    </td>
  );
};

export const TxtCell = ({ className, children }: CellProps) => {
  return (
    <Cell className={className}>
      <Txt as="span" variant="body-sm" className="w-full truncate">
        {children}
      </Txt>
    </Cell>
  );
};

export interface DateTimeCellProps extends Omit<CellProps, 'children'> {
  dateTime: Date;
}

export const DateTimeCell = ({ dateTime, ...props }: DateTimeCellProps) => {
  return (
    <Cell {...props}>
      <Txt as="span" variant="body" className="shrink-0">
        {formatDate(dateTime, 'date-time-seconds')}
      </Txt>
    </Cell>
  );
};

export interface EntryCellProps extends Omit<CellProps, 'children'> {
  name: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  meta?: React.ReactNode;
}

export const EntryCell = ({ name, description, icon, meta, ...props }: EntryCellProps) => {
  return (
    <Cell {...props}>
      <div className="flex items-center gap-3">
        {icon && (
          <Icon size="lg" className="text-foreground">
            {icon}
          </Icon>
        )}

        <div className="flex flex-col gap-0">
          <Txt as="span" variant="body" tone="ink">
            {name}
          </Txt>
          {description && (
            <Txt as="span" variant="meta" tone="muted" className="w-full max-w-75 truncate pt-1">
              {description}
            </Txt>
          )}
        </div>
        {meta}
      </div>
    </Cell>
  );
};
