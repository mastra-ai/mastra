import type { ComponentProps, ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react';
import { forwardRef } from 'react';
import { Cell } from './Cells';
import { resolveTableAlign, tableAlignClasses } from './table-align';
import type { TableAlign } from './table-align';
import { TablePagination } from './table-pagination';
import { TableRowButton } from './table-row-button';
import { TableRowLink } from './table-row-link';
import { forwardRowClick, isForwardedRowClick } from './table-row-target';
import { TableSortButton } from './table-sort-button';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export interface TableProps extends ComponentProps<'table'> {
  /** Applies to the raised surface around the table. */
  className?: string;
  children: ReactNode;
  columnDividers?: boolean;
  style?: CSSProperties;
  /** The table's `Table.Pagination`, which always sits 16px under the table. */
  footer?: ReactNode;
}

export function Table({ className, columnDividers, footer, ...props }: TableProps) {
  const table = (
    <div
      data-slot="table-container"
      data-column-dividers={columnDividers || undefined}
      className={cn('group/table w-full rounded-xl p-1', raisedSurfaceStyle, className)}
    >
      <div data-slot="table-scroll" className="overflow-x-auto rounded-lg">
        <div className="group-data-column-dividers/table:-ml-px">
          <table
            data-slot="table"
            className="w-full border-separate border-spacing-0 text-body-sm tabular-nums"
            tabIndex={0}
            {...props}
          />
        </div>
      </div>
    </div>
  );
  if (!footer) return table;
  return (
    <div className="flex flex-col gap-4">
      {table}
      {footer}
    </div>
  );
}

export type TableHeaderProps = ComponentProps<'thead'> & {
  placement?: 'above' | 'inside';
};

const insideHeaderStyles = [
  '[&>tr>th]:border-b [&>tr>th]:bg-row [&>tr>th]:bg-clip-padding',
  '[&>tr>th:first-child]:rounded-tl-lg [&>tr>th:last-child]:rounded-tr-lg',
];

function TableHeader({ className, placement = 'above', ...props }: TableHeaderProps) {
  const inside = placement === 'inside';
  return (
    <thead
      data-slot="table-header"
      data-placement={inside ? 'inside' : undefined}
      className={cn(inside && insideHeaderStyles, className)}
      {...props}
    />
  );
}

export interface ThProps extends Omit<ComponentProps<'th'>, 'align'> {
  align?: TableAlign | ComponentProps<'th'>['align'];
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

const headClass = cn(
  'group/head h-10 px-2 align-middle text-column whitespace-nowrap text-muted-foreground first:pl-3 last:pr-3',
  'border-transparent group-data-column-dividers/table:border-l group-data-column-dividers/table:px-3',
);

export const Th = ({ className, children, align, ...props }: ThProps) => {
  const headAlign = resolveTableAlign(align);
  return (
    <th
      className={cn(headClass, tableAlignClasses[headAlign], className)}
      data-slot="table-head"
      data-align={headAlign}
      {...props}
    >
      {children}
    </th>
  );
};

const tableBodyStyles = [
  '[&>tr+tr>td]:border-t',
  '[&>tr:first-child>td:first-child]:rounded-tl-lg',
  '[&>tr:first-child>td:last-child]:rounded-tr-lg',
  '[thead[data-placement=inside]+&>tr:first-child>td]:rounded-none',
];

export interface TbodyProps extends ComponentProps<'tbody'> {
  className?: string;
  children: ReactNode;
}

export const Tbody = ({ className, children, ...props }: TbodyProps) => (
  <tbody data-slot="table-body" className={cn(tableBodyStyles, className)} {...props}>
    {children}
  </tbody>
);

export interface RowProps extends Omit<ComponentPropsWithoutRef<'tr'>, 'onClick'> {
  className?: string;
  children: ReactNode;
  style?: CSSProperties;
  onClick?: () => void;
  tabIndex?: number;
}

export const Row = forwardRef<HTMLTableRowElement, RowProps>(({ className, children, onClick, ...props }, ref) => {
  const handleClick = (event: React.MouseEvent<HTMLTableRowElement>) => {
    // The click handed to the row target bubbles back here; the original click already ran onClick
    // and already reached the row's ancestors, so this copy stops at the row.
    if (isForwardedRowClick(event)) {
      event.stopPropagation();
      return;
    }
    forwardRowClick(event);
    onClick?.();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTableRowElement>) => {
    if (event.key === 'Enter' && onClick) {
      onClick();
    }
  };

  return (
    <tr
      className={cn(
        'has-[[data-row-target]]:cursor-pointer',
        'has-[[data-row-target]]:hover:*:bg-surface-panel',
        'has-[[data-row-target]:focus-visible]:*:bg-surface-panel',
        'has-[[data-row-target]:focus-visible]:outline-1 has-[[data-row-target]:focus-visible]:-outline-offset-1',
        'has-[[data-row-target]:focus-visible]:outline-border-focus has-[[data-row-target]:focus-visible]:outline-solid',
        onClick && 'cursor-pointer',
        className,
      )}
      data-slot="table-row"
      onClick={handleClick}
      ref={ref}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={handleKeyDown}
      {...props}
    >
      {children}
    </tr>
  );
});

Table.Header = TableHeader;
Table.Body = Tbody;
Table.Row = Row;
Table.Head = Th;
Table.Cell = Cell;
Table.RowLink = TableRowLink;
Table.RowButton = TableRowButton;
Table.SortButton = TableSortButton;
Table.Pagination = TablePagination;
