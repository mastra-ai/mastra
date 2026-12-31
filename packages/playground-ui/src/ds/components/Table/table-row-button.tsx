import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export type TableRowButtonProps = Omit<ComponentProps<'button'>, 'type'>;

export function TableRowButton({ className, ...props }: TableRowButtonProps) {
  return (
    <button
      type="button"
      data-slot="table-row-button"
      data-row-target=""
      // A `truncate` label puts the button's baseline at its bottom edge, which lifts it above the cell's middle.
      className={cn('cursor-pointer text-left align-top outline-none', className)}
      {...props}
    />
  );
}
