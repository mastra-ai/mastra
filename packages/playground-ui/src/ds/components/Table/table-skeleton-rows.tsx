import type { ComponentProps } from 'react';
import { Cell } from './Cells';
import { Row } from './Table';
import { LOADING_ROWS, SkeletonCell } from '@/ds/components/Skeleton/skeleton-cell';

/** The loaded column's own cell props, so a right-aligned or hidden column loads the same way. */
export type TableSkeletonColumn = Pick<ComponentProps<typeof Cell>, 'align' | 'className'>;

export interface TableSkeletonRowsProps {
  /** How many columns the loaded table has, or one entry per column when some are aligned or hidden. */
  columns: number | TableSkeletonColumn[];
  /** Placeholder rows; pass the page size when the table is paginated. */
  rows?: number;
}

/**
 * The loading state of a `Table`: skeleton rows inside the real table, under its real header. They use the real `Row`
 * and `Cell`, so they take the loaded rows' height and padding, and the same bars as `DataList.LoadingRows`.
 *
 * ```tsx
 * <Table aria-busy={isLoading}>
 *   <Table.Header>…</Table.Header>
 *   <Table.Body>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Table.Body>
 * </Table>
 * ```
 */
export function TableSkeletonRows({ columns, rows = LOADING_ROWS }: TableSkeletonRowsProps) {
  const cells: TableSkeletonColumn[] =
    typeof columns === 'number' ? Array.from({ length: columns }, () => ({})) : columns;

  return Array.from({ length: rows }, (_, row) => (
    <Row key={row} aria-hidden>
      {cells.map(({ align, className }, column) => (
        <Cell key={column} align={align} className={className}>
          <SkeletonCell
            row={row}
            column={column}
            className={align === 'end' || align === 'right' ? 'ml-auto' : undefined}
          />
        </Cell>
      ))}
    </Row>
  ));
}
