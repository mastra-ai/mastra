import { forwardRef } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import { useDataListRowWrapperContext } from './data-list-row-wrapper-context';
import { dataListRowStaticStyles } from './shared';
import type { DataListRowSharedProps } from './shared';
import { cn } from '@/lib/utils';

export type DataListRowStaticProps = ComponentPropsWithoutRef<'div'> &
  DataListRowSharedProps & {
    /**
     * Lay the row out like a `RowWrapper`: no gap and no padding, so a leading cell (a tree toggle, a checkbox)
     * sits flush at the start and an inner group of cells owns the column spacing. The static twin of a wrapper
     * around a `RowLink`, as `Top`'s `hasLeadingCell` is for the header.
     */
    hasLeadingCell?: boolean;
  };

/**
 * Non-interactive row. Use when a row should *display* like a regular row but
 * has no link target or click handler
 */
export const DataListRowStatic = forwardRef<HTMLDivElement, DataListRowStaticProps>(
  ({ children, className, colStart, colEnd, featured, variant, style, hasLeadingCell, ...rest }, ref) => {
    const isWrapped = useDataListRowWrapperContext();
    const hasColumnOverride = colStart !== undefined || colEnd !== undefined;
    const cellsClass = hasColumnOverride ? undefined : 'data-list-cells';
    const resolvedStyle = hasColumnOverride ? { ...style, gridColumn: `${colStart ?? 1} / ${colEnd ?? -1}` } : style;
    return (
      <div
        ref={ref}
        className={cn(
          isWrapped ? 'grid grid-cols-subgrid gap-4 px-3' : dataListRowStaticStyles,
          hasLeadingCell && 'gap-0 px-0',
          cellsClass,
          className,
        )}
        style={resolvedStyle}
        data-featured={featured || undefined}
        data-variant={variant ?? 'default'}
        {...rest}
      >
        {children}
      </div>
    );
  },
);

DataListRowStatic.displayName = 'DataListRowStatic';
