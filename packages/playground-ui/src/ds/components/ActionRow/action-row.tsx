import type { ComponentPropsWithoutRef } from 'react';

import { cn } from '@/lib/utils';

type DivProps = ComponentPropsWithoutRef<'div'>;

export interface ActionRowProps extends DivProps {
  /** `start` keeps both groups at the top of the line, for a start group that runs to several lines (a title over
   * its description). Defaults to `center`. */
  align?: 'center' | 'start';
  /** Docks the row at the top of a frame: 12px in from the sides, 8px above and below, the frame's rule under it. */
  docked?: boolean;
  /** Floats the row over a canvas: pointer events pass through the row and its groups to the canvas, and only the
   * controls in the groups take them. */
  floating?: boolean;
}

/** One toolbar line: a start group and an end group pushed apart, wrapping on narrow viewports. */
export function ActionRowRoot({
  className,
  align = 'center',
  docked = false,
  floating = false,
  ...props
}: ActionRowProps) {
  return (
    <div
      data-slot="action-row"
      className={cn(
        'flex min-h-control-md flex-wrap justify-between gap-1.5',
        align === 'start' ? 'items-start' : 'items-center',
        docked && 'border-b border-surface-rim px-3 py-2',
        floating && 'pointer-events-none [&>*>*]:pointer-events-auto',
        className,
      )}
      {...props}
    />
  );
}

/** Actions positioned on the left. Grows to fill the line; keeps a floor so the end group wraps under it instead of squeezing it. */
export function ActionRowStart({ className, ...props }: DivProps) {
  return (
    <div
      data-slot="action-row-start"
      className={cn('flex min-w-64 flex-auto flex-wrap items-center gap-1.5', className)}
      {...props}
    />
  );
}

/** Actions positioned on the right. Never shrinks; wraps under the start group when needed. */
export function ActionRowEnd({ className, ...props }: DivProps) {
  return (
    <div
      data-slot="action-row-end"
      className={cn('ml-auto flex shrink-0 items-center gap-1.5', className)}
      {...props}
    />
  );
}
