import type { ReactNode } from 'react';
import { DataListCell } from './data-list-cells';
import { useDataListColumnCount } from './data-list-reorder-context';
import { DataListRoot } from './data-list-root';
import type { DataListFit, DataListVariant } from './data-list-root';
import { DataListTop } from './data-list-top';
import { DataListTopCell } from './data-list-top-cell';
import { dataListRowOuterStyles, splitColumns } from './shared';
import { Skeleton } from '@/ds/components/Skeleton/skeleton';
import { LOADING_ROWS, SkeletonCell } from '@/ds/components/Skeleton/skeleton-cell';
import { cn } from '@/lib/utils';

const headerWidths = ['3rem', '5rem', '4rem', '3.5rem', '4.5rem', '3rem'] as const;

function SkeletonBar({ width, className }: { width: string; className?: string }) {
  return <Skeleton aria-hidden className={cn('h-3.5', className)} style={{ width }} />;
}

export type DataListLoadingRowsProps = {
  /** Announced while loading, e.g. "Loading agents". */
  label?: string;
  rows?: number;
  /** Defaults to the list's own column count. */
  columnCount?: number;
};

/**
 * The loading state of a list: skeleton rows inside the real list, under its real header.
 *
 * ```tsx
 * <DataList columns={columns}>
 *   <DataList.Top>…</DataList.Top>
 *   {isLoading ? <DataList.LoadingRows label="Loading agents" /> : rows}
 * </DataList>
 * ```
 */
export function DataListLoadingRows({
  label = 'Loading',
  rows = LOADING_ROWS,
  columnCount: columnCountProp,
}: DataListLoadingRowsProps) {
  const listColumnCount = useDataListColumnCount();
  const columnCount = columnCountProp ?? listColumnCount;

  return (
    <div role="status" aria-label={label} data-slot="data-list-loading-rows" className="contents">
      {Array.from({ length: rows }, (_, rowIdx) => (
        <div
          key={rowIdx}
          aria-hidden
          className={cn('data-list-cells grid grid-cols-subgrid gap-4 px-3', ...dataListRowOuterStyles)}
        >
          {Array.from({ length: columnCount }, (_, colIdx) => (
            <DataListCell key={colIdx}>
              <SkeletonCell row={rowIdx} column={colIdx} />
            </DataListCell>
          ))}
        </div>
      ))}
    </div>
  );
}

export type DataListSkeletonRowsProps = {
  columnCount: number;
  numberOfRows?: number;
};

/** @deprecated Use `DataList.LoadingRows`, which reads the column count from its list. */
export function DataListSkeletonRows({ columnCount, numberOfRows = 3 }: DataListSkeletonRowsProps) {
  return <DataListLoadingRows columnCount={columnCount} rows={numberOfRows} />;
}

export type DataListSkeletonProps = {
  /** Announced while loading, e.g. "Loading datasets". */
  label?: string;
  columns?: string;
  /** The loaded list's column labels, one per column; leave a column without a label empty. */
  headers?: ReactNode[];
  numberOfRows?: number;
  fit?: DataListFit;
  variant?: DataListVariant;
};

/**
 * A whole loading list, for hosts that don't have the real one mounted yet. Pass `headers` so the column labels show
 * from the first frame; where the real list is already there, use `DataList.LoadingRows` inside it instead.
 */
export function DataListSkeleton({
  label = 'Loading',
  columns = 'auto 1fr auto auto',
  headers,
  numberOfRows = LOADING_ROWS,
  fit,
  variant,
}: DataListSkeletonProps) {
  const columnParts = splitColumns(columns);
  const skeletonColumns = columnParts.map(col => (col === 'auto' ? 'minmax(6rem, auto)' : col)).join(' ');

  return (
    <div data-slot="data-list-skeleton" className="h-full min-h-0">
      <DataListRoot columns={skeletonColumns} fit={fit} variant={variant}>
        <DataListTop>
          {columnParts.map((_, colIdx) => (
            <DataListTopCell key={colIdx}>
              {headers ? (
                headers[colIdx]
              ) : (
                <SkeletonBar width={headerWidths[colIdx % headerWidths.length] ?? headerWidths[0]} className="h-3" />
              )}
            </DataListTopCell>
          ))}
        </DataListTop>
        <DataListLoadingRows label={label} rows={numberOfRows} />
      </DataListRoot>
    </div>
  );
}
