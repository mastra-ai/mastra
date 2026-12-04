import { forwardRef } from 'react';
import type { ComponentPropsWithoutRef } from 'react';
import { cn } from '@/lib/utils';

export type DataListGroupProps = ComponentPropsWithoutRef<'section'>;

/**
 * Rows sharing the list's columns. Groups stack as sections: each ends with the space that sets it off from the next.
 * Its rows pack at the top, so a group given more height than its rows (a stretched grid row, a collapsible
 * mid-animation) keeps them at their own height instead of spreading them out.
 */
export const DataListGroup = forwardRef<HTMLElement, DataListGroupProps>(({ className, ...rest }, ref) => {
  return (
    <section
      ref={ref}
      className={cn(
        'col-span-full grid grid-cols-subgrid content-start gap-y-px pb-4 [&>:not(.data-list-row)]:col-span-full',
        className,
      )}
      {...rest}
    />
  );
});

DataListGroup.displayName = 'DataListGroup';
