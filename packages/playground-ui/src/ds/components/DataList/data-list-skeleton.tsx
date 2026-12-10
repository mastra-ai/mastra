import type { ReactNode } from 'react';
import { DataListCell } from './data-list-cells';
import { useDataListColumnCount } from './data-list-reorder-context';
import { DataListRoot } from './data-list-root';
import type { DataListFit, DataListVariant } from './data-list-root';
import { DataListTop } from './data-list-top';
import { DataListTopCell } from './data-list-top-cell';
import { dataListRowOuterStyles, expandColumns } from './shared';
import type { DataListAlign } from './shared';
import { Skeleton } from '@/ds/components/Skeleton/skeleton';
import { LOADING_ROWS, SkeletonCell } from '@/ds/components/Skeleton/skeleton-cell';
import { cn } from '@/lib/utils';

const headerWidths = ['3rem', '5rem', '4rem', '3.5rem', '4.5rem', '3rem'] as const;

function SkeletonBar({ width, className }: { width: string; className?: string }) {
  return <Skeleton aria-hidden className={cn('h-3.5', className)} style={{ width }} />;
}

/** A loading column: the `align` its header and loaded cells have. */
export type DataListLoadingColumn = { align?: DataListAlign };

/**
 * The list's own header over its loading rows. Nothing in it takes a click or focus: the loaded list draws its header
 * anew, so a focused sort button would lose its focus as the rows land.
 */
export function DataListLoadingHeader({ children }: { children: ReactNode }) {
  return (
    <div inert className="contents">
      {children}
    </div>
  );
}

export type DataListLoadingRowsProps = {
  /** Announced while loading, e.g. "Loading agents". */
  label?: string;
  rows?: number;
  /**
   * Where each column's values sit, in order, when some are centered or right-aligned. Columns left out start at the
   * start. The list gives the column count.
   */
  columns?: readonly DataListLoadingColumn[];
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
export function DataListLoadingRows({ label = 'Loading', rows = LOADING_ROWS, columns }: DataListLoadingRowsProps) {
  const listColumnCount = useDataListColumnCount();
  const columnCount = Math.max(listColumnCount, columns?.length ?? 0);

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
              <SkeletonCell row={rowIdx} column={colIdx} align={columns?.[colIdx]?.align} />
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
  return <DataListLoadingRows columns={Array.from({ length: columnCount }, () => ({}))} rows={numberOfRows} />;
}

/** A loaded column's label, with its `align` when the column isn't start-aligned. */
export type DataListSkeletonHeader = string | { label: string; align?: DataListAlign };

export type DataListSkeletonProps = {
  /** Announced while loading, e.g. "Loading datasets". */
  label?: string;
  columns?: string;
  /** The loaded list's column labels, one per column; pass `''` for a column without one. */
  headers?: readonly DataListSkeletonHeader[];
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
  const columnParts = expandColumns(columns);
  const labels = headers?.map(header => (typeof header === 'string' ? { label: header } : header));
  const skeletonColumns = columnParts.map(col => (col === 'auto' ? 'minmax(6rem, auto)' : col)).join(' ');

  return (
    <div data-slot="data-list-skeleton" className="h-full min-h-0">
      <DataListRoot columns={skeletonColumns} fit={fit} variant={variant}>
        <DataListTop>
          {columnParts.map((_, colIdx) => (
            <DataListTopCell key={colIdx} align={labels?.[colIdx]?.align}>
              {labels ? (
                labels[colIdx]?.label
              ) : (
                <SkeletonBar width={headerWidths[colIdx % headerWidths.length] ?? headerWidths[0]} className="h-3" />
              )}
            </DataListTopCell>
          ))}
        </DataListTop>
        <DataListLoadingRows label={label} rows={numberOfRows} columns={labels} />
      </DataListRoot>
    </div>
  );
}
