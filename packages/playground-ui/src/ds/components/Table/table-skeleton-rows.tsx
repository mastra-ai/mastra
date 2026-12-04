import { Cell } from './Cells';
import { Row } from './Table';
import { LOADING_ROWS, SkeletonCell } from '@/ds/components/Skeleton/skeleton-cell';

export interface TableSkeletonRowsProps {
  /** How many columns the loaded table has, so every cell has a placeholder. */
  columns: number;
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
  return Array.from({ length: rows }, (_, row) => (
    <Row key={row} aria-hidden>
      {Array.from({ length: columns }, (_, column) => (
        <Cell key={column}>
          <SkeletonCell row={row} column={column} />
        </Cell>
      ))}
    </Row>
  ));
}
