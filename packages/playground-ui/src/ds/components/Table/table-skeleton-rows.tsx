import { Cell } from './Cells';
import { Row } from './Table';
import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';

const WIDTHS = ['w-24', 'w-16', 'w-20', 'w-28', 'w-14'] as const;

export interface TableSkeletonRowsProps {
  /** How many columns the loaded table has, so every cell has a placeholder. */
  columns: number;
  /** Placeholder rows, matching how many the loaded table usually shows. */
  rows?: number;
}

/**
 * Placeholder rows for a `Table` while its data loads. The real header stays; these rows use the real `Row` and
 * `Cell`, so they take the loaded rows' height and padding. Set `aria-busy` on the table while they show.
 *
 * ```tsx
 * <Table aria-busy={isLoading}>
 *   <Table.Header>…</Table.Header>
 *   <Table.Body>{isLoading ? <TableSkeletonRows columns={4} /> : rows}</Table.Body>
 * </Table>
 * ```
 */
export function TableSkeletonRows({ columns, rows = 3 }: TableSkeletonRowsProps) {
  return Array.from({ length: rows }, (_, row) => (
    <Row key={row} aria-hidden>
      {Array.from({ length: columns }, (_, column) => (
        <Cell key={column}>
          <SkeletonText className={WIDTHS[(row + column * 2) % WIDTHS.length]} />
        </Cell>
      ))}
    </Row>
  ));
}
