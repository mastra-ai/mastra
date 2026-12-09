import type { ComponentProps } from 'react';
import { useTableVariant } from './table-context';
import { tableRowTargetStyles } from './table-row-target';
import { cn } from '@/lib/utils';

export type TableRowButtonProps = Omit<ComponentProps<'button'>, 'type'>;

export function TableRowButton({ className, ...props }: TableRowButtonProps) {
  const variant = useTableVariant();
  return (
    <button
      type="button"
      data-slot="table-row-button"
      data-row-target=""
      // `align-top`: a button is inline-block, and one whose content clips (a `truncate` label) takes its bottom edge
      // as its baseline, which lifted it above the cell's middle by the font's descent.
      className={cn('cursor-pointer text-left align-top', ...tableRowTargetStyles(variant), className)}
      {...props}
    />
  );
}
